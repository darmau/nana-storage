/**
 * 构建期下载打码修复（LaMa）模型，供 vite 以 ?url 引入、输出成带 hash 的 /assets/ 静态资源（前端不请求任何第三方地址）。
 * 和 apps/processor/Dockerfile 是同一个地址、同一个 revision 和 sha256，换模型时两边一起改。
 * 已存在且校验通过就跳过下载；主站失败时回退 hf-mirror 镜像（HF_ENDPOINT 环境变量可覆盖主站主机）。
 * 流式写盘，临时文件 + rename 原子落盘；校验不匹配删掉文件并报错退出。
 * Workers Assets 单文件上限 25 MiB：下载后把模型切成 ≤20 MiB 的分片（lama-parts/part-NN.onnx），
 * 浏览器并行下载后拼回完整模型（lama.ts）。分片缺失或数量不对时重新切。
 */
import { createHash } from "node:crypto";
import { createReadStream, createWriteStream, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { mkdir, rename, rm, stat } from "node:fs/promises";
import { dirname, join } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { fileURLToPath } from "node:url";

const SHA256 = "cab19978adc306622fe37ef60d4a52103b99c98141d499c2a2366a7ed1255dbe";
const SIZE = 62074990;
const FILE_PATH = "g-ronimo/lama/resolve/7be723c92809c3b52f1bc11c1c403081b5243656/lama_512_int8.onnx";
const dest = join(dirname(fileURLToPath(import.meta.url)), "../src/assets/lama-512-int8.onnx");
const partsDir = join(dirname(dest), "lama-parts");
/** 分片大小：20 MiB，留出 25 MiB 平台上限的余量。 */
const PART_BYTES = 20 * 1024 * 1024;
const PART_COUNT = Math.ceil(SIZE / PART_BYTES);

/** 流式算文件的 sha256（模型约 62 MB，不整个读进内存）。 */
async function sha256Of(path) {
	const hash = createHash("sha256");
	await pipeline(createReadStream(path), hash);
	return hash.digest("hex");
}

/** 校验大小和 sha256，不匹配抛错。 */
async function verify(path) {
	const s = await stat(path);
	if (s.size !== SIZE) throw new Error(`size mismatch: ${s.size} != ${SIZE}`);
	const sum = await sha256Of(path);
	if (sum !== SHA256) throw new Error(`sha256 mismatch: ${sum}`);
}

/** 分片齐全且大小正确（数量、顺序、每片字节数）。 */
function partsOk() {
	try {
		const files = readdirSync(partsDir).filter((f) => /^part-\d+\.onnx$/.test(f)).sort();
		if (files.length !== PART_COUNT) return false;
		for (let i = 0; i < PART_COUNT; i++) {
			if (files[i] !== `part-${String(i).padStart(2, "0")}.onnx`) return false;
			if (statSync(join(partsDir, files[i])).size !== Math.min(PART_BYTES, SIZE - i * PART_BYTES)) return false;
		}
		return true;
	} catch {
		return false;
	}
}

/** 切成 ≤20 MiB 的分片（Workers Assets 单文件上限 25 MiB），浏览器并行下载后拼回（lama.ts）。 */
function splitParts() {
	const buf = readFileSync(dest);
	mkdirSync(partsDir, { recursive: true });
	for (const f of readdirSync(partsDir)) if (/^part-\d+\.onnx$/.test(f)) rmSync(join(partsDir, f));
	for (let i = 0; i < PART_COUNT; i++) {
		writeFileSync(join(partsDir, `part-${String(i).padStart(2, "0")}.onnx`), buf.subarray(i * PART_BYTES, (i + 1) * PART_BYTES));
	}
	console.log(`lama model split into ${PART_COUNT} parts`);
}

// 已存在且匹配就跳过下载（本地开发反复 predev 不重复下载）；分片缺了补切
try {
	await verify(dest);
	console.log(`lama model ok: ${dest}`);
	if (!partsOk()) splitParts();
	process.exit(0);
} catch {
	// 不存在或坏了，往下下载
}

const primary = (process.env.HF_ENDPOINT || "https://huggingface.co").replace(/\/+$/, "");
const hosts = [primary, "https://hf-mirror.com"];
await mkdir(dirname(dest), { recursive: true });
const tmp = `${dest}.tmp`;
let lastError;
for (const host of hosts) {
	const url = `${host}/${FILE_PATH}`;
	try {
		console.log(`downloading lama model: ${url}`);
		const res = await fetch(url, { signal: AbortSignal.timeout(10 * 60_000) });
		if (!res.ok || !res.body) throw new Error(`HTTP ${res.status}`);
		await pipeline(Readable.fromWeb(res.body), createWriteStream(tmp));
		await verify(tmp);
		await rename(tmp, dest);
		console.log(`lama model saved: ${dest}`);
		splitParts();
		process.exit(0);
	} catch (e) {
		lastError = e;
		console.warn(`failed from ${host}: ${e.message}`);
		await rm(tmp, { force: true });
	}
}
// 校验不匹配或全部地址失败：不留坏文件，报错退出
await rm(dest, { force: true });
console.error(`lama model download failed: ${lastError?.message}`);
process.exit(1);