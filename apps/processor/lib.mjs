import { videoProfile, matchesVideo, needsHeifRetry } from "./video-check.mjs";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { mkdir, open, readFile, rm, stat } from "node:fs/promises";
import { crc32 } from "node:zlib";
import { join } from "node:path";
import { pipeline } from "node:stream/promises";
import ort from "onnxruntime-node";
import { analyzeFaces, avatarSprite, FACE_MODEL_VER } from "./faces.mjs";
import {
	MASK_TILE,
	accumulateTile,
	fillPixels,
	localStrokes,
	maskBBox,
	maskRasterSize,
	netpbm,
	packTile,
	parseMask,
	rasterizeMask,
	regionFor,
	regionScale,
	tilePlan,
} from "./mask.mjs";

/**
 * 处理代码本体：容器的 HTTP 外壳（server.mjs）和设备端处理（apps/device）共用这一份，结果完全一致。
 * 输入都是已经落盘的文件（saveInput 写盘时顺便算好 sha256 / 大小 / CRC32），输出是 JSON 字段和输出文件路径。
 *
 * 容器的任务（都是 POST，请求体是原始文件）：
 *   /tasks/meta       → JSON { meta, sha256, size, crc32 }
 *   /tasks/derive     → JSON { meta, sha256, size, crc32, width, height, thumb, preview, fp }（图片为 base64 webp）
 *                       x-fingerprint: skip 时指纹和人脸都不算（旋转只重做缩略图）。算失败时 fp / faces 为 null，不影响其他结果。
 *                       x-mask：打码的笔画（mask.mjs），缩略图和预览上盖住的地方用 LaMa 修复补全；指纹和人脸照样按没打码的图算。
 *                       响应里的 mask 原样带回实际用过的笔画，Worker 据此确认（旧版容器不认这个头，不能悄悄生成没打码的预览）。
 *                       faces：{ model, faces: [{ x, y, w, h, px, score, sharpness, embedding }], sprite }，见 faces.mjs。视频不算。
 *   /tasks/transcode  → 非 HEVC 视频转 HEVC（transcodeTask）：JSON 加紧跟着的 MP4（x-json-length，同 compress）。
 *                       x-timeout-ms：ffmpeg 的硬超时。响应 in 是输入视频的校验和（完整性校验），out 是输出的 sha256 / 大小 / CRC32。
 *   /tasks/poster     → 从视频抽一帧做 Live Photo 封面（posterTask）：JSON 加紧跟着的 JPEG（x-json-length，同 compress）。
 *                       x-at-ms：帧的时间（毫秒）。响应 in 是输入视频的校验和（完整性校验），out 是抽出来的 JPEG。
 *   /tasks/compress   → 原图压缩（compressTask）：JSON 加紧跟着的压缩后的 WebP（x-json-length，同 derive 的 stream）。
 *   /tasks/compose    → 拼接 / 切割（composeTask）：请求体是几个原件首尾相接（saveInputs），响应同 compress。
 *
 * 每个外部进程都有硬超时（SIGKILL）。临时文件由调用方在任务结束时删除。
 */

const THUMB_BOX = "1440x480>"; // 时间线缩略图：高度 480（2x 屏上约 240px 行高）
const PREVIEW_EDGE = 3840; // 查看器用，覆盖 4K / iPad 全屏。和 shared 的 PREVIEW_LONG_EDGE 一致
const WEBP_Q = 80;
// effort=2：编码时间比默认的 4 少一半左右（3840 的预览每张少约 0.7 秒），文件大 4–6%，画质几乎一样（SSIM 0.980 → 0.978）。
// effort 3 和 4 一样慢，2 是分界线。
// keep=icc：只保留色彩配置，EXIF / XMP（包括 GPS）照样去掉。vipsthumbnail 不做色彩转换，
// 像素值还是原图色彩空间（iPhone 是 Display P3）的，去掉配置后浏览器会当成 sRGB，颜色发淡。
// 保留配置每张多几百字节；指纹读的像素值不变（vips thumbnail 同样不转换）。
const WEBP_OPTS = `Q=${WEBP_Q},keep=icc,effort=2`;

/**
 * 指纹（重复照片与主题）：
 *  - phash：32×32 灰度图做 DCT，取左上 8×8 与中位数比较，64 位，16 个十六进制字符。
 *  - embedding：CLIP ViT-B/32 图像向量，512 维，L2 归一化后按最大绝对值缩放成 int8（base64）。只用余弦相似度，缩放不影响结果。
 * 都按 EXIF 方向校正、但用户旋转之前的图像计算，旋转照片不会改变指纹。
 * MODEL_VER 和 Worker 的 FP_MODEL_VER 一致；换模型时一起改。
 */
const MODEL_VER = "clip-b32-q8";
const CLIP_SIZE = 224;
const CLIP_MEAN = [0.48145466, 0.4578275, 0.40821073];
const CLIP_STD = [0.26862954, 0.26130258, 0.27577711];
let clipSession;
/** 打码修复（LaMa）会话，见 mask.mjs 和 applyMask。 */
let lamaSession;

/**
 * 人脸（人物）：在长边 FACE_EDGE 的图上检测，见 faces.mjs。头像拼成一张 WebP（sprite，base64），没有脸时为 null。
 * 和指纹一样按用户旋转之前的图像计算。
 */
const FACE_EDGE = 1920;
/** ONNX 推理线程数：容器只有 1 vCPU，用 1；设备端由推理线程池（apps/device/inference.mjs）按 CPU 数决定。 */
const ORT_THREADS = Math.max(1, Number(process.env.ORT_THREADS) || 1);
const ORT_OPTS = { intraOpNumThreads: ORT_THREADS, interOpNumThreads: 1, graphOptimizationLevel: "all", logSeverityLevel: 3 };
let faceSessions;

/**
 * 推理会话从哪里来。默认在本线程用 onnxruntime 打开（容器只有 1 vCPU，没有别的可分）。
 * onnxruntime-node 的 run() 其实在调用它的线程上同步执行，设备端并发处理时所有推理会排队挤在主线程上，
 * 所以设备端换成 worker 线程池（setSessionFactory）。会话要有 inputNames、outputNames 和
 * run(feeds) → { [输出名]: { data } }；feeds 是 ort.Tensor。换线程数、换线程不改变推理结果。
 */
let openSession = (path, opts) => ort.InferenceSession.create(path, opts);
export function setSessionFactory(fn) {
	openSession = fn;
	clipSession = undefined;
	faceSessions = undefined;
	lamaSession = undefined;
}
export { ort };

export function run(cmd, args, { timeoutMs = 60_000, capture = true, env = process.env } = {}) {
	return new Promise((resolve, reject) => {
		const child = spawn(cmd, args, { env, stdio: ["ignore", capture ? "pipe" : "ignore", "pipe"] });
		const out = [];
		let err = "";
		child.stdout?.on("data", (d) => out.push(d));
		child.stderr.on("data", (d) => {
			if (err.length < 8000) err += d;
		});
		const timer = setTimeout(() => child.kill("SIGKILL"), timeoutMs);
		child.on("error", (e) => {
			clearTimeout(timer);
			reject(e);
		});
		child.on("close", (code, signal) => {
			clearTimeout(timer);
			if (code === 0) resolve(Buffer.concat(out));
			else reject(new Error(`${cmd} failed (${signal ?? code}): ${err.slice(-2000)}`));
		});
	});
}

/** 把输入流写到 path，同时算 sha256、大小和 CRC32（打包 zip 下载时要用）。 */
export async function saveInput(source, path) {
	const hash = createHash("sha256");
	let size = 0;
	let crc = 0;
	await pipeline(
		source,
		async function* (chunks) {
			for await (const chunk of chunks) {
				hash.update(chunk);
				crc = crc32(chunk, crc);
				size += chunk.length;
				yield chunk;
			}
		},
		createWriteStream(path),
	);
	return { path, sha256: hash.digest("hex"), size, crc32: crc >>> 0 };
}

/**
 * 常驻的 exiftool（-stay_open）：每次单独启动 exiftool 要先加载 Perl 和模块，约 80 毫秒，每个任务至少一次。
 * 一个进程同时只跑一条命令；最多 exiftoolMax 个进程（容器 1 个，设备端按 CPU 数，setExiftoolProcs），不够时排队。
 * 每条命令有硬超时：超时就 SIGKILL 这个进程（之后按需重新启动），和单独启动时一样。
 * 只用于读元数据（-json）；RAW 内嵌预览（-b 二进制输出）和改方向仍然单独启动。
 */
class ExifTool {
	constructor() {
		this.child = spawn("exiftool", ["-stay_open", "True", "-@", "-"], { stdio: ["pipe", "pipe", "pipe"] });
		this.seq = 0;
		this.out = "";
		this.err = "";
		this.pending = null;
		this.dead = false;
		this.child.stdout.setEncoding("utf8");
		this.child.stdout.on("data", (d) => {
			this.out += d;
			this.check();
		});
		this.child.stderr.on("data", (d) => {
			if (this.err.length < 8000) this.err += d;
		});
		const die = (e) => {
			this.dead = true;
			this.pending?.reject(e ?? new Error("exiftool exited"));
			this.pending = null;
		};
		this.child.on("error", die);
		this.child.on("close", () => die());
		// 空闲的常驻进程不应该让 Node 进程退不出去；有命令在跑时 ref（exec），否则等输出期间进程可能先退出
		this.ref(false);
	}

	ref(on) {
		for (const h of [this.child, this.child.stdin, this.child.stdout, this.child.stderr]) (on ? h.ref : h.unref)?.call(h);
	}

	exec(args, timeoutMs) {
		if (args.some((a) => /[\r\n]/.test(a))) return Promise.reject(new Error("bad exiftool argument"));
		const seq = ++this.seq;
		this.out = "";
		this.err = "";
		this.ref(true);
		return new Promise((res, rej) => {
			const resolve = (v) => {
				this.ref(false);
				res(v);
			};
			const reject = (e) => {
				this.ref(false);
				rej(e);
			};
			const timer = setTimeout(() => {
				this.child.kill("SIGKILL");
				die(new Error(`exiftool failed (timeout ${timeoutMs}ms)`));
			}, timeoutMs);
			const die = (e) => {
				clearTimeout(timer);
				this.dead = true;
				this.pending = null;
				reject(e);
			};
			this.pending = {
				marker: `{ready${seq}}`,
				resolve: (out) => {
					clearTimeout(timer);
					resolve({ out, err: this.err });
				},
				reject: (e) => {
					clearTimeout(timer);
					reject(new Error(`${e.message}: ${this.err.slice(-2000)}`));
				},
			};
			this.child.stdin.write(`${args.join("\n")}\n-execute${seq}\n`);
		});
	}

	check() {
		const p = this.pending;
		if (!p) return;
		const i = this.out.indexOf(p.marker);
		if (i < 0) return;
		const out = this.out.slice(0, i);
		this.out = this.out.slice(i + p.marker.length).replace(/^\r?\n/, "");
		this.pending = null;
		p.resolve(out);
	}
}

let exiftoolMax = 1;
const exiftools = [];
const exiftoolWaiting = [];

/** 最多同时运行几个常驻 exiftool（设备端并发处理时用）。 */
export function setExiftoolProcs(n) {
	exiftoolMax = Math.max(1, Math.floor(n) || 1);
}

async function exiftool(args, timeoutMs) {
	let tool = exiftools.find((t) => !t.busy && !t.dead);
	if (!tool && exiftools.filter((t) => !t.dead).length < exiftoolMax) {
		tool = new ExifTool();
		exiftools.push(tool);
	}
	if (!tool) tool = await new Promise((resolve) => exiftoolWaiting.push(resolve));
	tool.busy = true;
	try {
		return await tool.exec(args, timeoutMs);
	} finally {
		tool.busy = false;
		if (tool.dead) exiftools.splice(exiftools.indexOf(tool), 1);
		const next = exiftoolWaiting.shift();
		if (next) {
			// 进程死了就交给排队的人一个新的
			let t = tool.dead ? null : tool;
			if (!t) {
				t = new ExifTool();
				exiftools.push(t);
			}
			t.busy = true;
			next(t);
		}
	}
}

process.on("exit", () => {
	for (const t of exiftools) t.child.kill();
});

async function exif(path) {
	const { out, err } = await exiftool(["-json", "-n", "-api", "largefilesupport=1", "-ee3", path], 30_000);
	// 和单独启动时一样：读不了的文件（exiftool 退出码 1）要让任务失败。常驻模式没有退出码：没有 JSON，或者带 Error 字段
	let meta;
	try {
		[meta] = JSON.parse(out);
	} catch {
		throw new Error(`exiftool failed: ${(out + err).trim().slice(-2000)}`);
	}
	if (!meta || meta.Error) throw new Error(`exiftool failed: ${meta?.Error ?? "no output"}`);
	delete meta.SourceFile;
	delete meta.Directory;
	delete meta.FileName;
	// 不返回二进制/超长字段
	for (const [k, v] of Object.entries(meta)) {
		if (typeof v === "string" && (v.startsWith("(Binary data") || v.length > 2000)) delete meta[k];
	}
	return meta;
}

/** RAW：优先用内嵌的最大 JPEG 预览，没有再用 LibRaw 解码。 */
async function rawToImage(input, dir, meta) {
	for (const tag of ["JpgFromRaw", "PreviewImage", "OtherImage"]) {
		const out = join(dir, `embedded-${tag}.jpg`);
		try {
			const buf = await run("exiftool", ["-b", `-${tag}`, input], { timeoutMs: 30_000 });
			if (buf.length > 50_000) {
				await writeBuffer(out, buf);
				// 内嵌预览通常没有方向信息，从 RAW 复制过来
				if (meta.Orientation) {
					await run("exiftool", ["-overwrite_original", "-n", `-Orientation=${meta.Orientation}`, out], {
						timeoutMs: 15_000,
					});
				}
				return out;
			}
		} catch {}
	}
	await run("dcraw_emu", ["-T", "-w", "-Z", join(dir, "raw.tiff"), input], { timeoutMs: 120_000, capture: false });
	return join(dir, "raw.tiff");
}

async function writeBuffer(path, buf) {
	await pipeline(async function* () {
		yield buf;
	}, createWriteStream(path));
}

async function videoFrame(input, dir, meta) {
	const duration = Number(meta.Duration) || 0;
	const at = duration > 2 ? 1 : Math.max(0, duration / 2);
	const out = join(dir, "frame.jpg");
	await run("ffmpeg", ["-v", "error", "-ss", String(at), "-i", input, "-frames:v", "1", "-q:v", "2", "-y", out], {
		timeoutMs: 60_000,
		capture: false,
	});
	return out;
}

/** 裁切或打码过的照片另存一张未裁切、未打码的底图（编辑界面用），长边最多这么多。 */
const BASE_EDGE = 2048;

const header = async (path, field) => Number((await run("vipsheader", ["-f", field, path])).toString().trim());

/**
 * crop：0–1 的裁切框（相对于旋转之后的整张图），null 不裁切。裁切时缩略图和预览都是裁切后的。
 * mask：打码的笔画（parseMask 的结果，相对于旋转之前的整张图），null 不打码。
 * 裁切或打码时另外输出底图（旋转之后的整张图，不打码）。返回的 unrotated 是没有打码的，指纹和人脸用它。
 */
async function deriveImages(source, dir, rotation, onThumb, crop = null, mask = null) {
	const preview = join(dir, "preview.webp");
	// ">" 只缩小不放大
	const args = [source, "-s", `${PREVIEW_EDGE}x${PREVIEW_EDGE}>`, "-o", `${preview}[${WEBP_OPTS}]`];
	const deadline = Date.now() + 60_000;
	try {
		await run("vipsthumbnail", args);
	} catch (error) {
		if (!needsHeifRetry(error.message) || Date.now() >= deadline) throw error;
		// Confine compatibility mode to this one bounded decoder subprocess.
		await run("prlimit", ["--as=2147483648", "--", "vipsthumbnail", ...args], {
			timeoutMs: Math.max(1, deadline - Date.now()),
			env: { ...process.env, LIBHEIF_SECURITY_LIMITS: "OFF", VIPS_CONCURRENCY: "2" },
		});
	}
	let previewSrc = preview;
	if (mask) {
		previewSrc = join(dir, "preview-mask.webp");
		await applyMask(preview, previewSrc, dir, mask);
	}
	if (rotation) {
		const rotated = join(dir, "preview-rot.webp");
		await run("vips", ["rot", previewSrc, `${rotated}[${WEBP_OPTS}]`, `d${rotation}`], { timeoutMs: 30_000 });
		previewSrc = rotated;
	}
	// 旋转之后、裁切之前的尺寸：Worker 在没有 EXIF 尺寸时拿它当照片尺寸
	const width = await header(previewSrc, "width");
	const height = await header(previewSrc, "height");
	let basePath = null;
	if (crop || mask) {
		// 从没打码的预览缩小再转过去（小图转起来快）
		basePath = join(dir, "base.webp");
		const small = rotation ? join(dir, "base-unrotated.webp") : basePath;
		await run("vipsthumbnail", [preview, "-s", `${BASE_EDGE}x${BASE_EDGE}>`, "-o", `${small}[${WEBP_OPTS}]`], { timeoutMs: 30_000 });
		if (rotation) await run("vips", ["rot", small, `${basePath}[${WEBP_OPTS}]`, `d${rotation}`], { timeoutMs: 30_000 });
	}
	if (crop) {
		const [left, top, w, h] = cropPixels(crop, width, height);
		const cropped = join(dir, "preview-crop.webp");
		await run("vips", ["crop", previewSrc, `${cropped}[${WEBP_OPTS}]`, String(left), String(top), String(w), String(h)], {
			timeoutMs: 30_000,
		});
		previewSrc = cropped;
	}
	const thumb = join(dir, "thumb.webp");
	await run("vipsthumbnail", [previewSrc, "-s", THUMB_BOX, "-o", `${thumb}[${WEBP_OPTS}]`], { timeoutMs: 30_000 });
	onThumb?.(thumb);
	return { unrotated: preview, previewPath: previewSrc, basePath, width, height, thumbPath: thumb };
}

/**
 * 打码：src（未旋转的预览）上被笔画盖住的地方用 LaMa 修复（inpainting）补全，写到 out。
 * 只在笔画包围盒加边距的区域上推理：长边缩到 ≤ REGION_MAX，最多 4 块 512 瓦片（见 mask.mjs），
 * 容器耗时和照片分辨率无关。填充放大回区域尺寸、嵌进全尺寸画布，按蒙版混合。
 * 混合以原图为第一个输入，色彩配置（ICC）跟着它保留，和不打码的预览一样。
 */
async function applyMask(src, out, dir, strokes) {
	const W = await header(src, "width");
	const H = await header(src, "height");
	let input = src;
	// 灰度或带透明通道的（PNG 之类）先转成 3 通道，才能和填充逐像素混合
	if ((await header(src, "bands")) !== 3) {
		const srgb = join(dir, "mask-srgb.v");
		input = join(dir, "mask-rgb.v");
		await run("vips", ["colourspace", src, srgb, "srgb"], { timeoutMs: 30_000 });
		await run("vips", ["extract_band", srgb, input, "0", "--n", "3"], { timeoutMs: 30_000 });
	}
	// 在长边 1024 的小蒙版上找包围盒，加边距得到区域（换算回全分辨率像素）
	const [mw, mh] = maskRasterSize(W, H);
	const smallMask = rasterizeMask(strokes, mw, mh);
	const bbox = maskBBox(smallMask, mw, mh);
	if (!bbox) {
		// 笔画没盖住任何像素中心（极小的点）：和没打码一样
		await run("vips", ["copy", src, `${out}[${WEBP_OPTS}]`], { timeoutMs: 30_000 });
		return;
	}
	const reg = regionFor(bbox, mw, mh);
	const rx = Math.floor((reg.x * W) / mw);
	const ry = Math.floor((reg.y * H) / mh);
	const rw = Math.min(W - rx, Math.ceil((reg.w * W) / mw));
	const rh = Math.min(H - ry, Math.ceil((reg.h * H) / mh));
	// 裁出区域，长边缩到 ≤ REGION_MAX（不放大），模型只在这张小图上跑
	const regionV = join(dir, "mask-region.v");
	await run("vips", ["crop", input, regionV, String(rx), String(ry), String(rw), String(rh)], { timeoutMs: 30_000 });
	const [tw, th] = regionScale(rw, rh);
	// 注意 name 不能和 regionV 同名：rgbImage 会把 vips thumbnail 的输出写到 `${name}.v`，
	// 和输入是同一个文件时 vips 边读边截断，mmap 越界直接 SIGBUS。
	const { px } = await rgbImage(regionV, dir, tw, ["--size", "force"], "mask-region-small", th);
	const mask = rasterizeMask(localStrokes(strokes, { x: rx, y: ry, w: rw, h: rh }, W, H), tw, th);
	lamaSession ??= openSession("/app/model/lama-512-int8.onnx", ORT_OPTS).catch((e) => {
		lamaSession = undefined; // 下次再试
		throw e;
	});
	const session = await lamaSession;
	const fill = new Float32Array(tw * th * 3);
	const wsum = new Float32Array(tw * th);
	for (const tile of tilePlan(tw, th)) {
		const feeds = { input: new ort.Tensor("float32", packTile(px, tw, th, mask, tile), [1, 4, MASK_TILE, MASK_TILE]) };
		const res = await session.run(feeds);
		accumulateTile(fill, wsum, res.output.data, tw, th, tile);
	}
	const fillSmall = join(dir, "mask-fill.ppm");
	await writeBuffer(fillSmall, netpbm(fillPixels(fill, wsum), tw, th, 3));
	// 放大回区域尺寸，嵌进全尺寸画布（区域外是黑的，蒙版在那里都是 0，不会用到）
	const fillRegion = join(dir, "mask-fill-region.v");
	await run("vips", ["thumbnail", fillSmall, fillRegion, String(rw), "--height", String(rh), "--size", "force"], { timeoutMs: 30_000 });
	const fillBig = join(dir, "mask-fill-big.v");
	await run("vips", ["embed", fillRegion, fillBig, String(rx), String(ry), String(W), String(H), "--extend", "black"], { timeoutMs: 30_000 });
	// 蒙版取反：1 保留原图，0 用填充（ifthenelse 以原图为第一个输入）；从小图放大，边缘自然羽化
	const keepSmall = join(dir, "mask-keep.pgm");
	await writeBuffer(keepSmall, netpbm(smallMask.map((v) => 255 - v), mw, mh, 1));
	const keepBig = join(dir, "mask-keep-big.v");
	await run("vips", ["thumbnail", keepSmall, keepBig, String(W), "--height", String(H), "--size", "force"], { timeoutMs: 30_000 });
	await run("vips", ["ifthenelse", keepBig, input, fillBig, `${out}[${WEBP_OPTS}]`, "--blend"], { timeoutMs: 30_000 });
}

/** 裁切框换算成像素（left, top, width, height），至少 1 像素、不超出图片。 */
export function cropPixels(crop, width, height) {
	const left = Math.min(width - 1, Math.max(0, Math.round(crop.x * width)));
	const top = Math.min(height - 1, Math.max(0, Math.round(crop.y * height)));
	const w = Math.max(1, Math.min(width - left, Math.round(crop.w * width)));
	const h = Math.max(1, Math.min(height - top, Math.round(crop.h * height)));
	return [left, top, w, h];
}

/** 解析 x-crop 头（"x,y,w,h"，0–1 的比例）。没有时返回 null，不合法时抛错。 */
export function parseCrop(value) {
	if (value === undefined || value === null || value === "") return null;
	const n = String(value).split(",").map(Number);
	const [x, y, w, h] = n;
	if (n.length !== 4 || !n.every(Number.isFinite) || x < 0 || y < 0 || w <= 0 || h <= 0 || x + w > 1.000001 || y + h > 1.000001) {
		throw new Error("bad crop");
	}
	return { x, y, w, h };
}

/**
 * 缩放成 size×size 的 8 位 sRGB 像素（RGB 交错）。crop 为 true 时按短边缩放后居中裁剪，否则直接拉伸。
 * 常见情况（8/16 位的 sRGB 或灰度）只启动一次 vips，直接解析 .v 文件；其他色彩空间（CMYK 等）再交给 vips 转换。
 */
async function rgbPixels(source, dir, size, crop, name) {
	const fit = crop ? ["--crop", "centre"] : ["--size", "force"];
	const img = await rgbImage(source, dir, size, fit, name);
	if (img.width !== size || img.height !== size) throw new Error("unexpected pixel size");
	return img.px;
}

/** 缩放（参数同 vips thumbnail，height 默认和 size 相同）成 8 位 sRGB 像素，返回 { px, width, height }。 */
async function rgbImage(source, dir, size, fit, name, height = size) {
	const v = join(dir, `${name}.v`);
	await run("vips", ["thumbnail", source, v, String(size), "--height", String(height), ...fit], { timeoutMs: 30_000 });
	const img = readVipsFile(await readFile(v));
	if (img) return img;
	const b = join(dir, `${name}-srgb.v`);
	const c = join(dir, `${name}-rgb.v`);
	await run("vips", ["colourspace", v, b, "srgb"], { timeoutMs: 15_000 });
	await run("vips", ["extract_band", b, c, "0", "--n", "3"], { timeoutMs: 15_000 });
	const converted = readVipsFile(await readFile(c));
	if (!converted) throw new Error("unsupported pixel format");
	return converted;
}

/** 解析 libvips 的 .v 文件，要求是 size×size。不认识的格式返回 null。 */
export function fromVipsFile(buf, size) {
	const img = readVipsFile(buf);
	return img && img.width === size && img.height === size ? img.px : null;
}

/** 解析 libvips 的 .v 文件（64 字节头 + 未压缩像素），返回 { px, width, height }。不认识的格式返回 null。 */
export function readVipsFile(buf) {
	if (buf.length < 64) return null;
	// 魔数的字节序和数据相反：Intel（小端）文件以 b6 a6 f2 08 开头，SPARC（大端）以 08 f2 a6 b6 开头
	const magic = buf.readUInt32BE(0);
	const le = magic === 0xb6a6f208;
	if (!le && magic !== 0x08f2a6b6) return null;
	const u32 = (o) => (le ? buf.readUInt32LE(o) : buf.readUInt32BE(o));
	const [width, height, bands, format, coding, type] = [4, 8, 12, 20, 24, 28].map(u32);
	if (!width || !height || coding !== 0) return null;
	const grey = type === 1 || type === 26; // B_W / GREY16
	const rgb = type === 22 || type === 25; // sRGB / RGB16
	if (!((grey && bands <= 2) || (rgb && bands >= 3 && bands <= 4))) return null;
	const bytes = format === 0 ? 1 : format === 2 ? 2 : 0; // UCHAR / USHORT
	if (!bytes || buf.length < 64 + width * height * bands * bytes) return null;
	const sample = bytes === 1 ? (o) => buf[64 + o] : (o) => (le ? buf.readUInt16LE(64 + o * 2) : buf.readUInt16BE(64 + o * 2)) >> 8;
	const out = Buffer.alloc(width * height * 3);
	for (let i = 0; i < width * height; i++)
		for (let c = 0; c < 3; c++) out[i * 3 + c] = sample(i * bands + (grey ? 0 : c));
	return { px: out, width, height };
}

const DCT_N = 32;
const DCT_COS = Array.from({ length: 8 }, (_, u) =>
	Float64Array.from({ length: DCT_N }, (_, x) => Math.cos(((2 * x + 1) * u * Math.PI) / (2 * DCT_N))),
);

export function phashFromRgb(px) {
	const gray = new Float64Array(DCT_N * DCT_N);
	for (let i = 0; i < gray.length; i++) gray[i] = 0.299 * px[i * 3] + 0.587 * px[i * 3 + 1] + 0.114 * px[i * 3 + 2];
	// 只需要左上 8×8 的系数：先对行做 8 个频率，再对列
	const rows = new Float64Array(DCT_N * 8);
	for (let y = 0; y < DCT_N; y++)
		for (let u = 0; u < 8; u++) {
			let sum = 0;
			for (let x = 0; x < DCT_N; x++) sum += gray[y * DCT_N + x] * DCT_COS[u][x];
			rows[y * 8 + u] = sum;
		}
	const coef = new Float64Array(64);
	for (let v = 0; v < 8; v++)
		for (let u = 0; u < 8; u++) {
			let sum = 0;
			for (let y = 0; y < DCT_N; y++) sum += rows[y * 8 + u] * DCT_COS[v][y];
			coef[v * 8 + u] = sum;
		}
	const median = [...coef.slice(1)].sort((a, b) => a - b)[31]; // 不含直流分量
	let hex = "";
	for (let i = 0; i < 64; i += 4) {
		let nibble = 0;
		for (let j = 0; j < 4; j++) nibble = (nibble << 1) | (coef[i + j] > median ? 1 : 0);
		hex += nibble.toString(16);
	}
	return hex;
}

async function embed(px) {
	// 设备端会并发调用：会话只创建一次（存 Promise），run 本身可以并发
	clipSession ??= openSession("/app/model/clip-vision.onnx", {
		intraOpNumThreads: ORT_THREADS,
		interOpNumThreads: 1,
		graphOptimizationLevel: "all",
	}).catch((e) => {
		clipSession = undefined; // 下次再试
		throw e;
	});
	const session = await clipSession;
	const plane = CLIP_SIZE * CLIP_SIZE;
	const input = new Float32Array(3 * plane);
	for (let i = 0; i < plane; i++)
		for (let c = 0; c < 3; c++) input[c * plane + i] = (px[i * 3 + c] / 255 - CLIP_MEAN[c]) / CLIP_STD[c];
	const out = await session.run({ pixel_values: new ort.Tensor("float32", input, [1, 3, CLIP_SIZE, CLIP_SIZE]) });
	const v = out.image_embeds.data;
	let max = 0;
	for (const x of v) max = Math.max(max, Math.abs(x));
	if (!(max > 0)) throw new Error("empty embedding");
	const q = new Int8Array(v.length);
	for (let i = 0; i < v.length; i++) q[i] = Math.round((v[i] / max) * 127);
	return Buffer.from(q.buffer).toString("base64");
}

/** source：EXIF 方向已校正、用户旋转之前的图像。 */
async function fingerprint(source, dir) {
	try {
		const small = await rgbPixels(source, dir, DCT_N, false, "fp-hash");
		const clip = await rgbPixels(source, dir, CLIP_SIZE, true, "fp-clip");
		return { model: MODEL_VER, phash: phashFromRgb(small), embedding: await embed(clip) };
	} catch (e) {
		console.error("fingerprint failed:", String(e?.message ?? e).slice(0, 500));
		return null;
	}
}

/** 构建参数 NANA_FACES=off 时镜像里没有人脸模型，不做人脸识别（见 Dockerfile）。 */
export const FACES_ENABLED = process.env.NANA_FACES !== "off";

/** source：EXIF 方向已校正、用户旋转之前的图像。 */
async function faces(source, dir) {
	try {
		const { px, width, height } = await rgbImage(source, dir, FACE_EDGE, ["--size", "down"], "faces");
		faceSessions ??= Promise.all([openSession("/app/model/face-det.onnx", ORT_OPTS), openSession("/app/model/face-rec.onnx", ORT_OPTS)])
			.then(([det, rec]) => ({ det, rec }))
			.catch((e) => {
				faceSessions = undefined; // 下次再试
				throw e;
			});
		const found = await analyzeFaces(ort, await faceSessions, px, width, height);
		let sprite = null;
		if (found.boxes.length) {
			const ppm = join(dir, "faces.ppm");
			const webp = join(dir, "faces.webp");
			await writeBuffer(ppm, avatarSprite(px, width, height, found.boxes));
			await run("vips", ["copy", ppm, `${webp}[Q=${WEBP_Q},effort=2]`], { timeoutMs: 15_000 });
			sprite = (await readFile(webp)).toString("base64");
		}
		return { model: FACE_MODEL_VER, faces: found.faces, sprite };
	} catch (e) {
		console.error("faces failed:", String(e?.message ?? e).slice(0, 500));
		return null;
	}
}

/** input：saveInput 的结果加上 path。 */
export async function metaTask(input) {
	return { meta: await exif(input.path), sha256: input.sha256, size: input.size, crc32: input.crc32 };
}

/**
 * kind：image | raw | video。mode：
 *   full  元数据 + 缩略图 + 预览 + 指纹 + 人脸（视频不认人脸）
 *   skip  不算指纹和人脸（旋转只重做缩略图）
 * crop：裁切框（parseCrop 的结果），null 不裁切。
 * mask：打码的笔画（x-mask 的原始字符串，见 mask.mjs），null 不打码；body.mask 原样带回，表示确实打过码。
 * 裁切或打码时多一张未裁切、未打码的底图 basePath，否则为 null。
 * 返回 { body, thumbPath, previewPath, basePath }：body 是 JSON 字段。
 * onStep(step, thumbPath?)：可选的进度回调（设备端界面用）。step 依次是 decode、images、thumb（缩略图已经生成，带路径）、
 * fingerprint、faces；只调用实际会做的步骤。
 */
export async function deriveTask(
	input,
	dir,
	{ kind, rotation = 0, mode = "full", crop = null, mask = null, onStep = () => {} },
) {
	if (![0, 90, 180, 270].includes(rotation)) throw new Error("bad rotation");
	const strokes = parseMask(mask);
	if (!["full", "skip"].includes(mode)) throw new Error("bad mode");
	onStep("decode");
	const meta = await exif(input.path);
	let source = input.path;
	if (kind === "raw") source = await rawToImage(input.path, dir, meta);
	else if (kind === "video") source = await videoFrame(input.path, dir, meta);
	else if (kind !== "image") throw new Error("bad kind");
	const base = { meta, sha256: input.sha256, size: input.size, crc32: input.crc32 };
	onStep("images");
	const { unrotated, previewPath, thumbPath, basePath, width, height } = await deriveImages(
		source,
		dir,
		rotation,
		(path) => onStep("thumb", path),
		crop,
		strokes,
	);
	// 预览图（未旋转）比原件小得多，从它算指纹更快
	if (mode !== "skip") onStep("fingerprint");
	const fp = mode === "skip" ? null : await fingerprint(unrotated, dir);
	// 视频不认人脸（只有一帧，意义不大）；关掉人脸识别时 faces 为 null，Worker 不写任何人脸数据
	const doFaces = FACES_ENABLED && mode !== "skip" && kind !== "video";
	if (doFaces) onStep("faces");
	const found = doFaces ? await faces(unrotated, dir) : null;
	return { body: { ...base, width, height, fp, faces: found, mask: strokes ? mask : null }, thumbPath, previewPath, basePath };
}

/**
 * 非 HEVC 视频转成 HEVC（替换原件，见 apps/worker/src/process.ts）：保持分辨率、H.265（hvc1）+ AAC，
 * faststart 便于边下边播。返回 { body, outPath }：body.in 是输入视频的校验和（Worker 做完整性校验），
 * body.out 是输出的 sha256 / 大小 / CRC32。ffmpeg 默认 autorotate：解码时按显示矩阵转正，输出像素已经是正确方向。
 */
export async function transcodeTask(input, dir, { timeoutMs }) {
	const out = join(dir, "out.mp4");
	const deadline = Date.now() + timeoutMs;
	const remaining = () => {
		const ms = deadline - Date.now();
		if (ms <= 0) throw new Error("transcode timeout");
		return ms;
	};
	const probe = async path => videoProfile(JSON.parse((await run("ffprobe", [
		"-v", "error", "-show_streams", "-show_format", "-show_chapters", "-of", "json", path,
	], { timeoutMs: Math.min(15_000, remaining()) })).toString()));
	const original = { sha256: input.sha256, size: input.size, crc32: input.crc32 };
	const keep = { body: { in: original, out: null }, outPath: null };
	const before = await probe(input.path);
	if (!before) return keep;
	await run(
		"ffmpeg",
		[
			"-v", "error", "-xerror", "-i", input.path,
			"-map", "0:v:0", "-map", "0:a:0?",
			"-c:v", "libx265", "-tag:v", "hvc1", "-preset", "veryfast", "-crf", "23",
			"-pix_fmt", "yuv420p",
			"-c:a", "aac", "-b:a", "128k",
			"-movflags", "+faststart", "-y", out,
		],
		{ timeoutMs: remaining(), capture: false },
	);
	if (!matchesVideo(before, await probe(out))) return keep;
	// Decode the complete output before the worker is allowed to replace anything.
	await run("ffmpeg", ["-v", "error", "-xerror", "-i", out, "-map", "0", "-f", "null", "-"],
		{ timeoutMs: remaining(), capture: false });
	return { body: { in: original, out: await fileDigest(out), verified: true }, outPath: out };
}

/**
 * 从视频抽一帧做 Live Photo 封面（用户选的时间）。ffmpeg 默认 autorotate，抽出来已经是显示方向；
 * 全分辨率、高质量 JPEG。返回 { body, outPath }：body.in 是输入视频的校验和（Worker 做完整性校验），
 * body.out 是抽出来的 JPEG 的 sha256 / 大小 / CRC32 / 像素尺寸。
 */
export async function posterTask(input, dir, { atMs }) {
	if (!Number.isFinite(atMs) || atMs < 0) throw new Error("bad at-ms");
	const out = join(dir, "poster.jpg");
	await run(
		"ffmpeg",
		["-v", "error", "-ss", String(atMs / 1000), "-i", input.path, "-frames:v", "1", "-q:v", "2", "-y", out],
		{ timeoutMs: 60_000, capture: false },
	);
	const buf = await readFile(out);
	const body = {
		in: { sha256: input.sha256, size: input.size, crc32: input.crc32 },
		out: {
			sha256: createHash("sha256").update(buf).digest("hex"),
			size: buf.length,
			crc32: crc32(buf) >>> 0,
			width: await header(out, "width"),
			height: await header(out, "height"),
		},
	};
	return { body, outPath: out };
}

// ---------------------------------------------------------------- 原图压缩（/tasks/compress）

const SOI = 0xd8;
const EOI = 0xd9;
const SOS = 0xda;
const COM = 0xfe;
const isApp = (m) => (m >= 0xe0 && m <= 0xef) || m === COM;
/** 没有长度字段的标记：SOI、RST0–7、TEM */
const bare = (m) => m === SOI || (m >= 0xd0 && m <= 0xd7) || m === 0x01;
/** 基线 / 扩展 / 渐进的 8 位 Huffman 编码，libjpeg 能原样解码再编码；无损、算术编码、分层的不碰 */
const PLAIN_SOF = new Set([0xc0, 0xc1, 0xc2]);
const isSof = (m) => m >= 0xc0 && m <= 0xcf && m !== 0xc4 && m !== 0xc8 && m !== 0xcc;

/**
 * 解析 JPEG 的段结构（不解码像素）：
 *   meta  第一个 SOS 之前的 APPn / COM 段（含标记和长度，原样的字节）
 *   sof   { marker, precision, width, height, components: [{ h, v }] }
 *   end   主图 EOI 之后的偏移；后面还有数据（MPF 附图：HDR 增益图、景深图；动态照片的视频……）时 end < 文件长度
 * 不是完整的 JPEG 时抛错。
 */
export function parseJpeg(buf) {
	if (buf.length < 4 || buf[0] !== 0xff || buf[1] !== SOI) throw new Error("not a jpeg");
	const meta = [];
	let sof = null;
	let scanned = false;
	let i = 2;
	while (i + 1 < buf.length) {
		if (buf[i] !== 0xff) throw new Error("bad jpeg marker");
		const m = buf[i + 1];
		if (m === 0xff) {
			i++; // 段之间的填充
			continue;
		}
		if (m === EOI) return { meta, sof, end: i + 2 };
		if (bare(m)) {
			i += 2;
			continue;
		}
		if (i + 4 > buf.length) break;
		const next = i + 2 + buf.readUInt16BE(i + 2);
		if (next > buf.length) break;
		const seg = buf.subarray(i, next);
		if (isApp(m) && !scanned) meta.push(seg);
		if (isSof(m) && !sof && seg.length >= 10) {
			const n = seg[9];
			const components = [];
			for (let c = 0; c < n && 10 + c * 3 + 1 < seg.length; c++) components.push({ h: seg[11 + c * 3] >> 4, v: seg[11 + c * 3] & 15 });
			sof = { marker: m, precision: seg[4], height: seg.readUInt16BE(5), width: seg.readUInt16BE(7), components };
		}
		i = next;
		if (m === SOS) {
			scanned = true;
			// 熵编码数据：一直到下一个真正的标记（0xFF00 是转义，RSTn 在数据中间）
			for (;;) {
				i = buf.indexOf(0xff, i);
				if (i < 0 || i + 1 >= buf.length) throw new Error("truncated jpeg");
				const b = buf[i + 1];
				if (b === 0 || (b >= 0xd0 && b <= 0xd7)) i += 2;
				else break;
			}
		}
	}
	throw new Error("truncated jpeg");
}

const isMpf = (seg) => seg[1] === 0xe2 && seg.subarray(4, 8).toString("latin1") === "MPF\0";

/** MPF 里只是预览图的类型：Large Thumbnail（VGA / Full HD）。尼康等相机附在主图后面供机身回放，丢掉不损失任何东西 */
const MPF_PREVIEW = new Set([0x010001, 0x010002]);

/**
 * 主图 EOI 之后的数据是不是全都是 MPF 声明的预览图（加上图之间的填充）。
 * 任何一张附图不是预览图（HDR 增益图、视差图、全景帧……），或者有 MPF 没覆盖到的数据（动态照片的视频），
 * 或者解析不了，都返回 false（照旧按 extra-data 跳过）。
 */
export function onlyPreviewsAfter(src, parsed) {
	try {
		const mpfs = parsed.meta.filter(isMpf);
		if (mpfs.length !== 1) return false;
		const seg = mpfs[0];
		// MPF 的偏移量相对于段里 TIFF 头的位置
		const t = seg.byteOffset - src.byteOffset + 8;
		const le = src.toString("latin1", t, t + 2) === "II";
		const u16 = (o) => (le ? src.readUInt16LE(o) : src.readUInt16BE(o));
		const u32 = (o) => (le ? src.readUInt32LE(o) : src.readUInt32BE(o));
		const ifd = t + u32(t + 4);
		let list = null;
		for (let k = 0, n = u16(ifd); k < n; k++) {
			const e = ifd + 2 + k * 12;
			if (u16(e) === 0xb002) list = { count: u32(e + 4) / 16, at: t + u32(e + 8) };
		}
		if (!list || !Number.isInteger(list.count) || list.count < 2) return false;
		const ranges = [];
		for (let j = 1; j < list.count; j++) {
			const p = list.at + j * 16;
			const attr = u32(p);
			const size = u32(p + 4);
			const start = t + u32(p + 8);
			// 低 24 位是类型，24–26 位是格式（0 = JPEG）
			if (!MPF_PREVIEW.has(attr & 0xffffff) || ((attr >>> 24) & 7) !== 0) return false;
			if (start < parsed.end || start + size > src.length || src[start] !== 0xff || src[start + 1] !== SOI) return false;
			// 预览图自己带 HDR 增益图的标记时也不丢（不应该出现，只是保险）
			if (/hdrgm|GainMap/.test(src.toString("latin1", start, Math.min(start + size, start + 65536)))) return false;
			ranges.push([start, start + size]);
		}
		ranges.sort((a, b) => a[0] - b[0]);
		const padding = (from, to) => !src.subarray(from, to).some((b) => b !== 0 && b !== 0xff);
		let at = parsed.end;
		for (const [start, end] of ranges) {
			if (start < at || !padding(at, start)) return false;
			at = end;
		}
		return padding(at, src.length);
	} catch {
		return false;
	}
}

/** 长边超过 maxEdge 才等比例缩小（向下取整）；不需要缩小或会放大时返回 null。 */
export function downscaleSize(width, height, maxEdge) {
	if (!(maxEdge > 0) || Math.max(width, height) <= maxEdge) return null;
	const s = maxEdge / Math.max(width, height);
	return { width: Math.max(1, Math.floor(width * s)), height: Math.max(1, Math.floor(height * s)) };
}

/** 静态 / 动态 PNG 的尺寸。只认标准签名和 IHDR；后续编码、完整解码还会再检查文件是否损坏。 */
export function parsePng(buf) {
	const signature = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
	if (buf.length < 33 || !signature.every((b, i) => buf[i] === b) || buf.toString("ascii", 12, 16) !== "IHDR") return null;
	const width = buf.readUInt32BE(16);
	const height = buf.readUInt32BE(20);
	if (!width || !height) return null;
	let animated = false;
	for (let i = 8; i + 12 <= buf.length; ) {
		const length = buf.readUInt32BE(i);
		const next = i + 12 + length;
		if (next > buf.length) break;
		const type = buf.toString("ascii", i + 4, i + 8);
		if (type === "acTL") animated = true;
		i = next;
		if (type === "IEND") break;
	}
	return { width, height, animated };
}

/** 压缩前后必须一样的关键元数据（exiftool -n 的字段名）；完整元数据由 -TagsFromFile -all:all 复制。 */
const COMPRESS_SAME_TAGS = ["SubSecTimeOriginal", "OffsetTimeOriginal", "GPSLatitude", "GPSLongitude", "Orientation", "Make", "Model", "ContentIdentifier"];

// 只去掉与 24 小时制一致的冗余后缀，保留时区、秒和小数部分。
function captureTime(value) {
	if (typeof value !== "string") return value;
	return value
		.replace(/^(\d{4}:\d\d:\d\d (?:1[2-9]|2[0-3]):\d\d:\d\d)下午$/, "$1")
		.replace(/^(\d{4}:\d\d:\d\d (?:0\d|1[01]):\d\d:\d\d)上午$/, "$1")
		.replace(/^(\d{4}:\d\d:\d\d \d\d:\d\d)(Z|[+-]\d\d:\d\d)?$/, "$1:00$2")
		.replace(/Z$/, "+00:00");
}

async function captureTags(path) {
	const { out } = await exiftool(["-json", "-n", "-G1", "-DateTimeOriginal", "-XMP:DateCreated", "-XMP:SubSecTimeOriginal", path], 30_000);
	const [tags] = JSON.parse(out);
	if (!tags || tags.Error) throw new Error("cannot read capture time metadata");
	return tags;
}

function needsIptcTime(tags, before) {
	if (!tags || tags["Composite:DateTimeOriginal"] !== before ||
		tags["ExifIFD:DateTimeOriginal"] != null || tags["XMP-exif:DateTimeOriginal"] != null) return false;
	const xmp = captureTime(tags["XMP-photoshop:DateCreated"]);
	if (xmp == null) return true;
	// 仅当日期和时分秒一致而 XMP 缺时区时，另存带时区的 IPTC 时间。已有时区冲突仍交给校验拒绝。
	const iptc = captureTime(before);
	return typeof xmp === "string" && /[+-]\d\d:\d\d$/.test(iptc) &&
		xmp.replace(/\.\d+$/, "") === iptc.slice(0, -6);
}

async function sameCaptureTime(src, outPath, before, after) {
	if (!src) return captureTime(before) === captureTime(after);
	const dst = await captureTags(outPath);
	// 两个 XMP 字段可能本来就不一致，分别核对，不能用一个推导或覆盖另一个。
	const original = captureTime(src["XMP-photoshop:DateCreated"]);
	if (original !== captureTime(dst["XMP-photoshop:DateCreated"])) return false;
	if (src["XMP-exif:SubSecTimeOriginal"] !== dst["XMP-exif:SubSecTimeOriginal"]) return false;
	if (captureTime(before) === captureTime(after)) return true;
	if (!before || after != null || src["Composite:DateTimeOriginal"] !== before ||
		src["ExifIFD:DateTimeOriginal"] != null || typeof original !== "string") return false;
	// IPTC 只精确到秒。XMP 可更精确，但复制前后的亚秒必须完全相同。
	return original === captureTime(before) || original.replace(/(\d\d:\d\d:\d\d)\.\d+(?=Z|[+-]|$)/, "$1") === captureTime(before);
}

// 无损回退时逐像素校验，绕过 JPEG/WebP 各自的缩略解码器。分块读原始像素，避免整张图驻留在 JS 堆里。
async function decodedPixelHash(path, width, height, dir) {
	const raw = join(dir, "decoded.raw");
	await run("vips", ["colourspace", path, raw, "srgb"], { timeoutMs: 120_000 });
	const bytes = (await stat(raw)).size;
	const bands = bytes / (width * height);
	if (bands !== 3 && bands !== 4) throw new Error("unexpected decoded pixel format");
	const hash = createHash("sha256");
	const alpha = createHash("sha256");
	let opaque = true;
	for await (const block of createReadStream(raw, { highWaterMark: 192 * 1024 })) {
		if (bands === 4) {
			if (block.length % 4) throw new Error("incomplete RGBA pixel");
			const rgb = Buffer.allocUnsafe((block.length / 4) * 3);
			const mask = Buffer.allocUnsafe(block.length / 4);
			for (let i = 3, j = 0; i < block.length; i += 4) {
				mask[i >> 2] = block[i];
				if (block[i] !== 255) opaque = false;
				// WebP 可清空完全透明像素的 RGB。
				if (block[i] === 0) block[i - 3] = block[i - 2] = block[i - 1] = 0;
				rgb[j++] = block[i - 3];
				rgb[j++] = block[i - 2];
				rgb[j++] = block[i - 1];
			}
			hash.update(rgb);
			alpha.update(mask);
		} else hash.update(block);
	}
	await rm(raw);
	return hash.digest("hex") + (opaque ? "" : alpha.digest("hex"));
}

async function vipsNumber(args) {
	return Number((await run("vips", args, { timeoutMs: 120_000 })).toString().trim());
}

/** 两边缩到同一个尺寸、转成 8 位 sRGB 再逐像素比对；带 Alpha 的先预乘，避免全透明区域无意义的 RGB 差异造成误报。 */
export async function pixelDiff(inputPath, outPath, width, height, dir) {
	const [a, b, a8, b8, as, bs, ap, bp, d, e] = ["cmp-a.v", "cmp-b.v", "cmp-a8.v", "cmp-b8.v", "cmp-as.v", "cmp-bs.v", "cmp-ap.v", "cmp-bp.v", "cmp-d.v", "cmp-e.v"].map(
		(n) => join(dir, n),
	);
	const k = Math.min(1, 1024 / Math.max(width, height));
	const cmp = [String(Math.max(1, Math.round(width * k))), "--height", String(Math.max(1, Math.round(height * k))), "--size", "force", "--no-rotate"];
	await run("vips", ["thumbnail", inputPath, a, ...cmp], { timeoutMs: 60_000 });
	await run("vips", ["thumbnail", outPath, b, ...cmp], { timeoutMs: 60_000 });
	// WebP 会把灰度展开成 RGB；先统一色彩空间，灰度 + Alpha 的 2 / 4 通道差异才不会被误报成透明通道丢失。
	// 色彩转换要在 8 位化之前，否则 16 位 PNG 的高位会被直接截断。
	await run("vips", ["colourspace", a, as, "srgb"], { timeoutMs: 30_000 });
	await run("vips", ["colourspace", b, bs, "srgb"], { timeoutMs: 30_000 });
	await run("vips", ["cast", as, a8, "uchar"], { timeoutMs: 30_000 });
	await run("vips", ["cast", bs, b8, "uchar"], { timeoutMs: 30_000 });
	const [aBands, bBands] = [await header(a8, "bands"), await header(b8, "bands")];
	const alpha = (n) => n === 2 || n === 4;
	let [ca, cb] = [a8, b8];
	if (aBands === 4 && bBands === 3) {
		// WebP 可省略完全不透明的 Alpha。检查编码输入的原始精度和尺寸，避免缩略图抹掉局部透明度。
		const bands = await header(inputPath, "bands");
		const format = (await run("vipsheader", ["-f", "format", inputPath])).toString();
		const opaque = format.includes("VIPS_FORMAT_USHORT") ? 65535 : format.includes("VIPS_FORMAT_UCHAR") ? 255 : null;
		if (!alpha(bands) || !opaque) throw new Error("compressed image lost its alpha channel");
		const channel = join(dir, "cmp-alpha.v");
		await run("vips", ["extract_band", inputPath, channel, String(bands - 1)], { timeoutMs: 120_000 });
		if ((await vipsNumber(["min", channel])) !== opaque) throw new Error("compressed image lost its alpha channel");
		await run("vips", ["extract_band", a8, ap, "0", "--n", "3"], { timeoutMs: 30_000 });
		ca = ap;
	} else if (aBands !== bBands) {
		throw new Error("compressed image channel count changed");
	} else if (alpha(aBands)) {
		await run("vips", ["premultiply", a8, ap], { timeoutMs: 30_000 });
		await run("vips", ["premultiply", b8, bp], { timeoutMs: 30_000 });
		[ca, cb] = [ap, bp];
	}
	await run("vips", ["subtract", ca, cb, d], { timeoutMs: 30_000 });
	await run("vips", ["abs", d, e], { timeoutMs: 30_000 });
	return vipsNumber(["avg", e]);
}

/**
 * 原图压缩：JPEG / PNG / 已处理过的 WebP 优先编码成 quality 对应的有损 WebP，色差超限时改用无损 WebP，不因为节省不足而跳过。
 * 编码时去掉元数据，再用 exiftool 从原文件复制 EXIF（含 MakerNote）、XMP、ICC、IPTC 等所有可写元数据；
 * 缩小时同步改 EXIF 的 PixelX/YDimension。透明通道保留。maxEdge 是长边上限，只有超过才缩小，绝不放大。
 * 尺寸都是文件里存的方向（没按 Orientation 转）。
 * 返回 { body, outPath }。body：{ sha256, size, crc32（输入的）, width, height（原图的）, skipped,
 *   out: { sha256, size, crc32, mime, width, height } | null }。
 * 不能安全处理时 outPath 为 null，skipped 是原因（原图不动）：
 *   not-jpeg      不是 PNG / WebP，也不是 8 位 Huffman 编码的 JPEG（无损 / 算术编码 / 12 位）
 *   colourspace   JPEG 不是 1 或 3 个通道（CMYK 之类）
 *   extra-data    JPEG 主图后面还有数据（HDR 增益图、景深图、动态照片的视频……），重新编码会丢掉。
 *                 只有 MPF 预览图（尼康等相机的机身回放用图）的不算，照常压缩、丢掉预览图
 *   animated      动态 PNG / WebP，不能只保留第一帧
 *   too-large     超过 maxBytes
 *   webp-size     长边超过 WebP 的 16383 上限；指定更小的 maxEdge 后可以处理
 * 压缩后校验：WebP 文件头、完整解码、精确尺寸、有损时比较缩略图平均差值，无损时核对全尺寸像素；JPEG 还检查关键元数据。
 * 任何一项不对就抛错（任务失败，原图不动）。
 */
export async function compressTask(input, dir, { quality, maxBytes, maxDiff, maxEdge = 0, onStep = () => {} }) {
	if (!Number.isInteger(quality) || quality < 50 || quality > 100) throw new Error("bad quality");
	if (!Number.isInteger(maxEdge) || maxEdge < 0 || maxEdge > 16_383) throw new Error("bad max edge");
	let base = { sha256: input.sha256, size: input.size, crc32: input.crc32, width: null, height: null };
	const skip = (skipped) => ({ body: { ...base, skipped, out: null }, outPath: null });
	if (input.size > maxBytes) return skip("too-large");
	onStep("decode");
	const src = await readFile(input.path);
	const png = parsePng(src);
	let parsed = null;
	let width;
	let height;
	if (png) {
		({ width, height } = png);
		if (png.animated) return skip("animated");
	} else if (src.toString("ascii", 0, 4) === "RIFF" && src.toString("ascii", 8, 12) === "WEBP") {
		[width, height] = await Promise.all([header(input.path, "width"), header(input.path, "height")]);
		if ((await header(input.path, "n-pages").catch(() => 1)) > 1) return skip("animated");
	} else {
		try {
			parsed = parseJpeg(src);
		} catch {
			return skip("not-jpeg");
		}
		const { sof } = parsed;
		if (!sof || !PLAIN_SOF.has(sof.marker) || sof.precision !== 8) return skip("not-jpeg");
		({ width, height } = sof);
		if (sof.components.length !== 1 && sof.components.length !== 3) return skip("colourspace");
		// 后面只有 MPF 预览图的照常压缩，预览图丢掉（MPF 段也不复制）
		if (src.subarray(parsed.end).some((b) => b !== 0 && b !== 0xff) && !onlyPreviewsAfter(src, parsed)) return skip("extra-data");
	}
	base = { ...base, width, height };
	const size = downscaleSize(width, height, maxEdge);
	if (Math.max(width, height) > 16_383 && !size) return skip("webp-size");
	const target = size ?? { width, height };

	onStep("encode");
	const outPath = join(dir, "compressed.webp");
	// 以实际送入编码器的像素为基准，避免把缩放滤波的差异（甚至把小图放大）算成编码损失。
	const reference = size ? join(dir, "resized.v") : input.path;
	if (size) {
		await run("vips", ["thumbnail", input.path, reference, String(size.width), "--height", String(size.height), "--size", "force", "--no-rotate"], {
			timeoutMs: 150_000,
		});
	}
	// 合成的 SubSecDateTimeOriginal 反写时可能删除原始亚秒字段，只复制实际存储的标签。
	const copyMeta = ["-overwrite_original", "-TagsFromFile", input.path, "-all:all", "--Composite:all", "-icc_profile"];
	const before = parsed ? await exif(input.path) : null;
	// 逐字段复制会漏掉 XMP-exif 中的非标准亚秒标签，JPEG 的 XMP 按整块保留。
	if (before) copyMeta.push("-XMP");
	const tags = before?.DateTimeOriginal && before.TimeCreated ? await captureTags(input.path) : null;
	const migrateTime = needsIptcTime(tags, before?.DateTimeOriginal);
	if (size) copyMeta.push("-n", `-EXIF:ExifImageWidth=${size.width}`, `-EXIF:ExifImageHeight=${size.height}`);
	copyMeta.push(outPath);
	const encode = async (lossless) => {
		const opts = lossless ? "lossless=true,Q=40" : `Q=${quality}`;
		await run("vips", ["copy", reference, `${outPath}[${opts},keep=none]`], { timeoutMs: 150_000 });
		await run("exiftool", copyMeta, { timeoutMs: 60_000 });
		// 同一条命令里整块 XMP 会覆盖单字段写入，迁移需在复制之后执行。
		if (migrateTime) {
			await run("exiftool", [
				"-overwrite_original", "-n", "-TagsFromFile", input.path, "-XMP-exif:DateTimeOriginal<Composite:DateTimeOriginal", outPath,
			], { timeoutMs: 60_000 });
		}
		const out = await readFile(outPath);

		onStep("verify");
		if (out.toString("ascii", 0, 4) !== "RIFF" || out.toString("ascii", 8, 12) !== "WEBP") throw new Error("compression did not produce WebP");
		if ((await header(outPath, "width")) !== target.width || (await header(outPath, "height")) !== target.height) {
			throw new Error("compressed image does not match the target dimensions");
		}
		// 完整解码和像素比对会同时检查透明通道，避免 WebP 转换把透明区域变成纯色。
		await run("vips", ["avg", `${outPath}[fail_on=warning]`], { timeoutMs: 120_000 });
		if (lossless) {
			const pixels = (path) => decodedPixelHash(path, target.width, target.height, dir);
			if ((await pixels(reference)) !== (await pixels(outPath))) throw new Error("lossless WebP changed pixels");
			return { out, diff: 0 };
		}
		const diff = await pixelDiff(reference, outPath, target.width, target.height, dir);
		return { out, diff };
	};
	let result = await encode(false);
	// 有损 WebP 的色度子采样会破坏细密彩色边缘，即使 Q=100 也无法避免。只重试一次，仍执行全部校验。
	if (Number.isFinite(result.diff) && result.diff > maxDiff) {
		onStep("encode");
		result = null; // 重试前释放第一次编码的 Buffer
		result = await encode(true);
	}
	const { out, diff } = result;
	if (!(diff <= maxDiff)) throw new Error(`compressed image differs too much (${diff.toFixed(2)})`);
	if (before) {
		const after = await exif(outPath);
		const changed = COMPRESS_SAME_TAGS.filter((k) => JSON.stringify(before[k] ?? null) !== JSON.stringify(after[k] ?? null));
		if (!(await sameCaptureTime(tags, outPath, before.DateTimeOriginal, after.DateTimeOriginal))) changed.unshift("DateTimeOriginal");
		if (changed.length) throw new Error(`metadata changed: ${changed.join(", ")}`);
	}

	return {
		body: {
			...base,
			skipped: null,
			out: { sha256: createHash("sha256").update(out).digest("hex"), size: out.length, crc32: crc32(out) >>> 0, mime: "image/webp", ...target },
		},
		outPath,
	};
}

// ---------------------------------------------------------------- 拼接与切割（/tasks/compose）

/**
 * 请求体是几个文件首尾相接（拼接时有几张原图就有几个），按 sizes 切开分别写到 dir 下的 input-0、input-1 …，
 * 同时算各自的 sha256、大小和 CRC32（和 saveInput 一样）。数据比 sizes 多或少都抛错。
 */
export async function saveInputs(source, dir, sizes) {
	if (!sizes.length || !sizes.every((n) => Number.isInteger(n) && n > 0)) throw new Error("bad input sizes");
	const out = [];
	let fh = null;
	let hash;
	let crc = 0;
	let left = 0;
	const finish = async () => {
		await fh.close();
		const i = out.length;
		out.push({ path: join(dir, `input-${i}`), sha256: hash.digest("hex"), size: sizes[i], crc32: crc >>> 0 });
		fh = null;
	};
	try {
		for await (const chunk of source) {
			let off = 0;
			while (off < chunk.length) {
				if (!fh) {
					if (out.length >= sizes.length) throw new Error("request body is longer than the inputs");
					fh = await open(join(dir, `input-${out.length}`), "w");
					hash = createHash("sha256");
					crc = 0;
					left = sizes[out.length];
				}
				const part = chunk.subarray(off, off + Math.min(left, chunk.length - off));
				hash.update(part);
				crc = crc32(part, crc);
				await fh.write(part);
				left -= part.length;
				off += part.length;
				if (left === 0) await finish();
			}
		}
	} finally {
		await fh?.close().catch(() => {});
	}
	if (out.length !== sizes.length) throw new Error("request body ended early");
	return out;
}

const headerText = async (path, field) => (await run("vipsheader", ["-f", field, path])).toString().trim();

/**
 * 一张原图整理成照片现在看起来的样子：按 EXIF 方向转正、8 位 sRGB 三通道（透明的地方铺白色），
 * 再按用户的旋转、裁切处理（和预览一样的顺序）。写到 dir 下自己的子目录里，返回 .v 文件和尺寸。
 * 色彩统一转到 sRGB：几张原图的色彩配置可能不同（P3 / sRGB），拼在一起只能用同一个。
 */
async function composeTile(input, dir, index, { kind, rotation, crop }) {
	const sub = join(dir, `tile-${index}`);
	await mkdir(sub);
	let source = input.path;
	if (kind === "raw") source = await rawToImage(input.path, sub, await exif(input.path));
	else if (kind !== "image") throw new Error("bad kind");
	const step = (name) => join(sub, `${name}.v`);
	let cur = step("srgb");
	// 盒子比任何图都大、只缩小不放大：不缩放，只转正方向和转色彩
	await run("vips", ["thumbnail", source, cur, "10000000", "--height", "10000000", "--size", "down", "--export-profile", "srgb"], {
		timeoutMs: 120_000,
	});
	const next = async (name, args) => {
		const to = step(name);
		await run("vips", [args[0], cur, to, ...args.slice(1)], { timeoutMs: 120_000 });
		cur = to;
	};
	let bands = await header(cur, "bands");
	if (bands === 2 || bands === 4) {
		await next("flat", ["flatten", "--background", "255"]);
		bands -= 1;
	}
	if (bands === 1) await next("rgb", ["colourspace", "srgb"]);
	else if (bands > 3) await next("rgb3", ["extract_band", "0", "--n", "3"]);
	if ((await headerText(cur, "format")) !== "uchar") await next("u8", ["cast", "uchar"]);
	if (rotation) await next("rot", ["rot", `d${rotation}`]);
	if (crop) {
		const [left, top, w, h] = cropPixels(crop, await header(cur, "width"), await header(cur, "height"));
		await next("crop", ["crop", String(left), String(top), String(w), String(h)]);
	}
	return { path: cur, width: await header(cur, "width"), height: await header(cur, "height"), dir: sub };
}

/** 文件的 sha256 和 CRC32（流式读，生成的 JPEG 可能有上百 MB）。 */
async function fileDigest(path) {
	const hash = createHash("sha256");
	let crc = 0;
	let size = 0;
	for await (const chunk of createReadStream(path)) {
		hash.update(chunk);
		crc = crc32(chunk, crc);
		size += chunk.length;
	}
	return { sha256: hash.digest("hex"), size, crc32: crc >>> 0 };
}

/** 新照片带上第一张原图的拍摄时间和位置（不带 ContentIdentifier：新照片不是 Live Photo）。 */
const COMPOSE_TAGS = [
	"DateTimeOriginal", "SubSecTimeOriginal", "OffsetTimeOriginal", "CreateDate", "OffsetTime",
	"GPSLatitude", "GPSLatitudeRef", "GPSLongitude", "GPSLongitudeRef", "GPSAltitude", "GPSAltitudeRef",
];
/**
 * 切割出来的还带上相机和镜头。拼接的不带：拼好的图不是一次拍摄，而且相机拍的、长宽比 ≥ 2 的照片会被当成全景（exif.ts）。
 */
const CAMERA_TAGS = ["Make", "Model", "LensMake", "LensModel"];

/**
 * 拼接 / 切割，生成一张新的 JPEG（quality，sRGB，不带色彩配置）。
 * tiles：每个输入的 { kind: image | raw, rotation, crop }，和 inputs 一一对应。op：
 *   { mode: "stitch", direction }            按顺序拼接：vertical 上下（每张缩到最窄那张的宽度），horizontal 左右（缩到最矮那张的高度），不放大
 *   { mode: "split", direction, pieces: [{ from, to }] }   只有一个输入，按段切割：vertical 取 [from, to) 比例的行，horizontal 取列
 * 都按照片现在看起来的样子（方向、用户旋转、裁切）处理。结果超过 maxPixels / maxEdge 就抛错。
 * 元数据只从第一张原图复制拍摄时间、位置（切割的还有相机），见 COMPOSE_TAGS。
 * 拼接不用 vips join / arrayjoin（逐张 join 每次都要写一遍整张图；arrayjoin 会把每格补成一样大）：
 * 宽度相同的图上下相接，原始像素就是首尾相接，所以每张存成 raw 接在一个文件后面，再整个读回来编码。
 * 左右拼接先把每张顺时针转 90°，上下接好之后再整个转回来。
 * 返回 { body: { inputs: [{ sha256, size, crc32 }], outputs: [{ sha256, size, crc32, width, height }] }, paths }。
 */
export async function composeTask(inputs, dir, { tiles, op, quality, maxPixels, maxEdge, onStep = () => {} }) {
	if (!Number.isInteger(quality) || quality < 50 || quality > 100) throw new Error("bad quality");
	if (tiles.length !== inputs.length) throw new Error("bad tiles");
	if (!["vertical", "horizontal"].includes(op?.direction)) throw new Error("bad direction");
	if (op.mode === "stitch") {
		if (inputs.length < 2) throw new Error("stitch needs at least 2 images");
	} else if (op.mode === "split") {
		if (inputs.length !== 1 || !Array.isArray(op.pieces) || !op.pieces.length || op.pieces.length > 10) throw new Error("bad split");
		let end = 0;
		for (const { from, to } of op.pieces) {
			if (!(Number.isFinite(from) && Number.isFinite(to) && from >= end && from < to && to <= 1)) throw new Error("bad split");
			end = to;
		}
	} else throw new Error("bad mode");
	for (const t of tiles) if (![0, 90, 180, 270].includes(t.rotation)) throw new Error("bad rotation");
	const vertical = op.direction === "vertical";
	const check = (w, h) => {
		if (w > maxEdge || h > maxEdge || w * h > maxPixels) throw new Error(`result too large (${w}x${h})`);
	};

	onStep("decode");
	const parts = [];
	for (let i = 0; i < inputs.length; i++) parts.push(await composeTile(inputs[i], dir, i, tiles[i]));

	onStep("compose");
	const outputs = [];
	const paths = [];
	const encode = async (image) => {
		onStep("encode");
		const outPath = join(dir, `composed-${outputs.length}.jpg`);
		await run("vips", ["copy", image, `${outPath}[Q=${quality},optimize_coding,keep=none]`], { timeoutMs: 180_000 });
		try {
			await run("exiftool", ["-overwrite_original", "-n", "-TagsFromFile", inputs[0].path, ...[...COMPOSE_TAGS, ...(op.mode === "split" ? CAMERA_TAGS : [])].map((t) => `-${t}`), outPath], {
				timeoutMs: 30_000,
			});
		} catch (e) {
			// 只是少了拍摄信息（Worker 那边的拍摄时间、位置照样从原照片复制），不让任务失败
			console.error("compose metadata failed:", String(e?.message ?? e).slice(0, 300));
		}
		const width = await header(outPath, "width");
		const height = await header(outPath, "height");
		outputs.push({ ...(await fileDigest(outPath)), width, height });
		paths.push(outPath);
	};

	if (op.mode === "split") {
		// 整组只解码一次，逐块编码后释放临时像素文件。
		const [p] = parts;
		const length = vertical ? p.height : p.width;
		for (const { from, to } of op.pieces) {
			const start = Math.min(length - 1, Math.round(from * length));
			const size = Math.max(1, Math.min(length, Math.round(to * length)) - start);
			const [w, h] = vertical ? [p.width, size] : [size, p.height];
			check(w, h);
			const image = join(dir, "piece.v");
			const box = vertical ? ["0", String(start), String(w), String(h)] : [String(start), "0", String(w), String(h)];
			await run("vips", ["crop", p.path, image, ...box], { timeoutMs: 120_000 });
			await encode(image);
			await rm(image);
		}
	} else {
		// 统一的边：上下拼接是宽度，左右拼接是高度
		const edge = Math.min(...parts.map((p) => (vertical ? p.width : p.height)));
		const lengths = parts.map((p) => (vertical ? Math.max(1, Math.round((p.height * edge) / p.width)) : Math.max(1, Math.round((p.width * edge) / p.height))));
		const total = lengths.reduce((a, b) => a + b, 0);
		const [w, h] = vertical ? [edge, total] : [total, edge];
		check(w, h);
		const raw = join(dir, "joined.raw");
		const sink = createWriteStream(raw);
		for (let i = 0; i < parts.length; i++) {
			const p = parts[i];
			let cur = p.path;
			const [tw, th] = vertical ? [edge, lengths[i]] : [lengths[i], edge];
			if (p.width !== tw || p.height !== th) {
				const to = join(p.dir, "scaled.v");
				// 按精确的目标尺寸缩放（两个方向各自的比例），拼起来的边严丝合缝
				await run("vips", ["resize", cur, to, String(tw / p.width), "--vscale", String(th / p.height)], { timeoutMs: 120_000 });
				cur = to;
			}
			if (!vertical) {
				const to = join(p.dir, "turned.v");
				await run("vips", ["rot", cur, to, "d90"], { timeoutMs: 120_000 });
				cur = to;
			}
			const [rw, rh] = [await header(cur, "width"), await header(cur, "height")];
			if (rw !== edge || rh !== lengths[i]) throw new Error("tile size mismatch");
			const bytes = join(p.dir, "tile.raw");
			await run("vips", ["rawsave", cur, bytes], { timeoutMs: 120_000 });
			await pipeline(createReadStream(bytes), sink, { end: false });
			// 每张接上之后立刻删掉，临时目录最多同时有一张的 raw
			await rm(p.dir, { recursive: true, force: true });
		}
		await new Promise((resolve, reject) => sink.end((e) => (e ? reject(e) : resolve())));
		let image = join(dir, "joined.v");
		await run("vips", ["rawload", raw, image, String(edge), String(total), "3", "--interpretation", "srgb"], { timeoutMs: 120_000 });
		if (!vertical) {
			const turned = join(dir, "joined-back.v");
			await run("vips", ["rot", image, turned, "d270"], { timeoutMs: 120_000 });
			image = turned;
		}
		await encode(image);
	}
	return {
		body: { inputs: inputs.map(({ sha256, size, crc32 }) => ({ sha256, size, crc32 })), outputs },
		paths,
	};
}
