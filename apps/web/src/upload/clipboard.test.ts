import { describe, expect, it } from "vitest";
import { downloadImage, imageFileName, parseImageUrl } from "./clipboard";

describe("剪贴板图片链接", () => {
	it("只接受完整的 http(s) URL", () => {
		expect(parseImageUrl("  https://example.com/photo.jpg?size=large  ")?.href).toBe("https://example.com/photo.jpg?size=large");
		expect(parseImageUrl("http://localhost/photo.png")?.hostname).toBe("localhost");
		expect(parseImageUrl("看看 https://example.com/photo.jpg")).toBeNull();
		expect(parseImageUrl("javascript:alert(1)")).toBeNull();
		expect(parseImageUrl("ftp://example.com/photo.jpg")).toBeNull();
		expect(parseImageUrl("https://user:secret@example.com/photo.jpg")).toBeNull();
		expect(parseImageUrl("不是链接")).toBeNull();
	});

	it("按响应类型生成上传所需的扩展名", () => {
		expect(imageFileName(new URL("https://example.com/IMG_1.JPEG?x=1"), "image/jpeg")).toBe("IMG_1.jpeg");
		expect(imageFileName(new URL("https://example.com/%E7%8C%AB"), "image/png")).toBe("猫.png");
		expect(imageFileName(new URL("https://example.com/photo.php"), "image/jpeg")).toBe("photo.jpg");
		expect(imageFileName(new URL("https://example.com/"), "image/webp")).toBe("image.webp");
		expect(imageFileName(new URL("https://example.com/.hidden"), "image/png")).toBe("hidden.png");
	});

	it("下载成可交给上传队列的 File", async () => {
		const file = await downloadImage(
			new URL("https://example.com/photo"),
			async () => new Response(new Uint8Array([1, 2, 3]), { headers: { "Content-Type": "image/png; charset=binary" } }),
		);
		expect(file.name).toBe("photo.png");
		expect(file.type).toBe("image/png");
		expect(file.size).toBe(3);
	});

	it("拒绝下载失败、空文件和非图片响应", async () => {
		const url = new URL("https://example.com/photo.jpg");
		await expect(downloadImage(url, async () => new Response(null, { status: 404 }))).rejects.toThrow();
		await expect(downloadImage(url, async () => new Response(new Uint8Array(), { headers: { "Content-Type": "image/jpeg" } }))).rejects.toThrow();
		await expect(downloadImage(url, async () => new Response("<html></html>", { headers: { "Content-Type": "text/html" } }))).rejects.toThrow();
	});
});
