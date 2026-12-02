import { t } from "../i18n";

/** 上传队列支持的静态图片类型；SVG 等可执行或尚未支持的格式不进入队列。 */
const IMAGE_TYPES: Record<string, readonly string[]> = {
	"image/jpeg": ["jpg", "jpeg"],
	"image/jpg": ["jpg", "jpeg"],
	"image/png": ["png"],
	"image/webp": ["webp"],
	"image/heic": ["heic"],
	"image/heif": ["heif"],
	"image/avif": ["avif"],
	"image/gif": ["gif"],
	"image/tiff": ["tif", "tiff"],
};

/** 剪贴板必须只有一个完整的 http(s) URL，不尝试从一段文字里猜测链接。 */
export function parseImageUrl(text: string): URL | null {
	try {
		const url = new URL(text.trim());
		if ((url.protocol !== "https:" && url.protocol !== "http:") || url.username || url.password) return null;
		return url;
	} catch {
		return null;
	}
}

/** 沿用 URL 最后的文件名，并按实际响应类型补齐或修正扩展名（上传队列按扩展名分组）。 */
export function imageFileName(url: URL, mime: string): string {
	let name = url.pathname.split("/").pop() ?? "";
	try {
		name = decodeURIComponent(name);
	} catch {
		// 地址里有不完整的转义时仍可使用原始文件名。
	}
	name = name.replace(/[\u0000-\u001f\u007f/\\]/g, "_").replace(/^\.+/, "").trim();
	const match = /\.([^.]+)$/.exec(name);
	const extension = match?.[1]?.toLowerCase() ?? "";
	const stem = (match ? name.slice(0, -match[0].length) : name).slice(0, 180) || "image";
	const extensions = IMAGE_TYPES[mime]!;
	return `${stem}.${extensions.includes(extension) ? extension : extensions[0]}`;
}

/** 下载后先核对响应类型，再变成普通 File，之后与系统文件选择器上传走完全相同的流程。 */
export async function downloadImage(url: URL, fetcher: typeof fetch = fetch): Promise<File> {
	let blob: Blob;
	try {
		const response = await fetcher(url, { credentials: "omit", headers: { Accept: "image/*" } });
		if (!response.ok) throw new Error(`HTTP ${response.status}`);
		blob = await response.blob();
	} catch {
		throw new Error(t.upload.clipboardDownloadFailed);
	}
	const mime = blob.type.split(";")[0]!.trim().toLowerCase();
	if (!blob.size || !Object.hasOwn(IMAGE_TYPES, mime)) throw new Error(t.upload.clipboardNotImage);
	return new File([blob], imageFileName(url, mime), { type: mime, lastModified: Date.now() });
}
