/** 读响应体，超过 max 字节就放弃（不信任 Content-Length）。 */
export async function readCapped(res: Response, max: number): Promise<Uint8Array | null> {
	const declared = Number(res.headers.get("content-length"));
	if (declared > max) {
		await res.body?.cancel();
		return null;
	}
	if (!res.body) return new Uint8Array();
	const reader = res.body.getReader();
	const chunks: Uint8Array[] = [];
	let total = 0;
	for (;;) {
		const { done, value } = await reader.read();
		if (done) break;
		total += value.byteLength;
		if (total > max) {
			await reader.cancel();
			return null;
		}
		chunks.push(value);
	}
	const out = new Uint8Array(total);
	let at = 0;
	for (const c of chunks) {
		out.set(c, at);
		at += c.byteLength;
	}
	return out;
}

export const hex = (buf: ArrayBuffer) => [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
