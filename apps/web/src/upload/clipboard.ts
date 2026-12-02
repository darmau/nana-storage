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
