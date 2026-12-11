import { Hono } from "hono";
import { z } from "zod";
import { guardStub } from "./guard";
import { enqueueJob, jobInsert } from "./jobs";
import { originalKey } from "./keys";
import { hex, readCapped } from "./remote";
import { sniff } from "./sniff";
import { ulid } from "./ulid";
import { existingAsset } from "./uploads";

/**
 * 从公开 URL 导入一张图片：下载、去重、写 R2、建 process 任务全部在 Worker 完成，浏览器不受图片站 CORS 限制。
 * 只由已登录的主人点击触发，没有自动重试。手动跟随少量重定向，每一跳都重新做地址校验。
 * 拒绝本机 / 私网 IP 字面值、非标准端口和 URL 凭据；响应按实际上限截断，文件类型只认 magic bytes。
 */

const MAX_BYTES = 40 * 1024 ** 2;
const FETCH_TIMEOUT_MS = 30_000;
const MAX_REDIRECTS = 3;
const EXT: Record<string, string> = {
	"image/jpeg": "jpg",
	"image/png": "png",
	"image/webp": "webp",
	"image/heic": "heic",
	"image/heif": "heif",
	"image/avif": "avif",
	"image/gif": "gif",
	"image/tiff": "tif",
};

function publicIpv4(host: string): boolean | null {
	const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
	if (!m) return null;
	const n = m.slice(1).map(Number);
	if (n.some((x) => x > 255)) return false;
	const [a = 0, b = 0, c = 0] = n;
	if (a === 0 || a === 10 || a === 127 || a >= 224) return false;
	if (a === 100 && b >= 64 && b <= 127) return false;
	if (a === 169 && b === 254) return false;
	if (a === 172 && b >= 16 && b <= 31) return false;
	if (a === 192 && ((b === 0 && (c === 0 || c === 2)) || b === 88 || b === 168)) return false;
	if (a === 198 && ((b >= 18 && b <= 19) || (b === 51 && c === 100))) return false;
	if (a === 203 && b === 0 && c === 113) return false;
	return true;
}

/** 返回语法有效且适合 Worker 出站的公开地址。域名 DNS 解析仍由 Cloudflare 的公共出口完成。 */
export function parsePublicImageUrl(raw: string): URL | null {
	let url: URL;
	try {
		url = new URL(raw.trim());
	} catch {
		return null;
	}
	if ((url.protocol !== "https:" && url.protocol !== "http:") || url.port || url.username || url.password) return null;
	const host = url.hostname.toLowerCase().replace(/\.$/, "");
	if (host.includes(":")) {
		// IPv6 只允许全球单播 2000::/3，排除回环、链路本地、ULA 和 IPv4-mapped 地址。
		const first = Number.parseInt(host.replace(/^\[|\]$/g, "").split(":")[0] || "0", 16);
		return first >= 0x2000 && first < 0x4000 ? url : null;
	}
	const ipv4 = publicIpv4(host);
	if (ipv4 !== null) return ipv4 ? url : null;
	if (
		!host.includes(".") ||
		host === "localhost" ||
		host.endsWith(".localhost") ||
		host.endsWith(".local") ||
		host.endsWith(".internal") ||
		!/^[a-z0-9.-]+$/.test(host)
	)
		return null;
	return url;
}

/** 沿用 URL 最后的文件名，并按实际文件类型补齐或修正扩展名。 */
export function imageFileName(url: URL, mime: string): string {
	let name = url.pathname.split("/").pop() ?? "";
	try {
		name = decodeURIComponent(name);
	} catch {
		// 地址里有不完整的转义时仍可使用原始文件名。
	}
	name = name.replace(/[\u0000-\u001f\u007f/\\]/g, "_").replace(/^\.+/, "").trim();
	const stem = name.replace(/\.[^.]+$/, "").slice(0, 180) || "image";
	return `${stem}.${EXT[mime] ?? "jpg"}`;
}

async function download(url: URL): Promise<{ response: Response; finalUrl: URL } | null> {
	let current = url;
	const signal = AbortSignal.timeout(FETCH_TIMEOUT_MS);
	for (let redirects = 0; redirects <= MAX_REDIRECTS; redirects++) {
		if (!parsePublicImageUrl(current.href)) return null;
		const response = await fetch(current, {
			headers: { Accept: "image/*", "User-Agent": "nana-storage-image-import/1.0" },
			redirect: "manual",
			signal,
		});
		if ([301, 302, 303, 307, 308].includes(response.status)) {
			const location = response.headers.get("location");
			await response.body?.cancel();
			if (!location || redirects === MAX_REDIRECTS) return null;
			try {
				current = new URL(location, current);
			} catch {
				return null;
			}
			continue;
		}
		if (response.status !== 200) {
			await response.body?.cancel();
			return null;
		}
		return { response, finalUrl: current };
	}
	return null;
}

const Body = z.object({
	url: z.string().max(4096),
	folderId: z.string().max(64).nullable().optional(),
	tzOffsetMin: z.number().int().min(-14 * 60).max(14 * 60),
});

type Bindings = { Bindings: Env };
export const imageImport = new Hono<Bindings>();

imageImport.post("/", async (c) => {
	const body = Body.parse(await c.req.json());
	const url = parsePublicImageUrl(body.url);
	if (!url) return c.json({ error: "bad image url" }, 400);
	const env = c.env;
	const folderId = body.folderId ?? null;
	if (folderId && !(await env.DB.prepare("SELECT 1 FROM folders WHERE id = ?").bind(folderId).first()))
		return c.json({ error: "folder not found" }, 404);

	let data: Uint8Array | null;
	let finalUrl = url;
	try {
		const result = await download(url);
		if (!result) return c.json({ error: "image unavailable" }, 502);
		finalUrl = result.finalUrl;
		data = await readCapped(result.response, MAX_BYTES);
	} catch {
		return c.json({ error: "image unavailable" }, 502);
	}
	if (!data) return c.json({ error: "file too large" }, 413);
	const type = sniff(data.subarray(0, 64));
	if (!type || type.category !== "image") return c.json({ error: "unsupported or mismatched file type" }, 415);
	const name = imageFileName(finalUrl, type.mime);
	const sha256 = hex(await crypto.subtle.digest("SHA-256", data));
	const { found } = await existingAsset(env, [sha256]);
	const dup = found.get(sha256);
	if (dup) return c.json({ status: "duplicate", assetId: dup });
	if (!(await guardStub(env).reserveUpload(data.byteLength))) return c.json({ error: "guard tripped" }, 503);

	const now = Date.now();
	const assetId = ulid(now);
	const fileId = ulid();
	const key = originalKey("photo", assetId, fileId);
	await env.PHOTOS.put(key, data, { sha256, httpMetadata: { contentType: "application/octet-stream" } });
	const job = jobInsert(env.DB, assetId, "process");
	try {
		await env.DB.batch([
			env.DB.prepare(
				`INSERT INTO assets (id, kind, status, folder_id, client_mtime, tz_offset_min, created_at, updated_at)
				 VALUES (?, 'photo', 'pending', ?, ?, ?, ?, ?)`,
			).bind(assetId, folderId, now, body.tzOffsetMin, now, now),
			env.DB.prepare(
				`INSERT INTO asset_files (id, asset_id, role, r2_key, mime, size, sha256, original_name, created_at)
				 VALUES (?, ?, 'original', ?, ?, ?, ?, ?, ?)`,
			).bind(fileId, assetId, key, type.mime, data.byteLength, sha256, name, now),
			job.stmt,
		]);
	} catch (e) {
		await env.PHOTOS.delete(key);
		if (String(e).includes("UNIQUE")) return c.json({ status: "duplicate", assetId: null });
		throw e;
	}
	try {
		await enqueueJob(env, job.id);
	} catch (e) {
		console.error(JSON.stringify({ event: "enqueue_failed", jobId: job.id, error: String(e).slice(0, 500) }));
	}
	console.log(JSON.stringify({ event: "image_imported", assetId }));
	return c.json({ status: "imported", assetId });
});
