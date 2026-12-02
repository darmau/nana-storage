import { describe, expect, it } from "vitest";
import { parseImageUrl } from "./clipboard";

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
});
