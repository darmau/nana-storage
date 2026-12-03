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

/** 只接管真的剪贴板图片；普通文本粘贴保持浏览器原来的行为。 */
export function clipboardImages(data: Pick<DataTransfer, "files"> | null): File[] {
	if (!data) return [];
	return [...data.files].filter((file) => file.type.startsWith("image/"));
}
