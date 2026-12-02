import { SELF, env } from "cloudflare:test";
import { afterEach, beforeAll, beforeEach, describe, expect, it, type MockInstance } from "vitest";
import { guardStub } from "../src/guard";
import { imageFileName, parsePublicImageUrl } from "../src/imageImport";
import { authHeaders, mockAccessJwks } from "./helpers";

let jwks: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;
beforeAll(() => {
	mockAccessJwks();
	jwks = (globalThis.fetch as unknown as MockInstance<typeof fetch>).getMockImplementation()!;
});

beforeEach(async () => {
	await guardStub(env).reset();
	await env.DB.batch([
		env.DB.prepare("DELETE FROM jobs"),
		env.DB.prepare("DELETE FROM asset_files"),
		env.DB.prepare("DELETE FROM assets"),
		env.DB.prepare("DELETE FROM folders"),
	]);
});

function mockOutbound(routes: Record<string, () => Response>) {
	const calls: string[] = [];
	(globalThis.fetch as unknown as MockInstance<typeof fetch>).mockImplementation(async (input, init) => {
		const url = input instanceof Request ? input.url : String(input);
		const route = routes[url];
		if (route) {
			calls.push(url);
			return route();
		}
		return jwks(input, init);
	});
	return calls;
}
afterEach(() => (globalThis.fetch as unknown as MockInstance<typeof fetch>).mockImplementation(jwks));

async function call(body: unknown): Promise<{ status: number; json: any }> {
	const res = await SELF.fetch("http://example.com/api/imports/image", {
		method: "POST",
		headers: await authHeaders({ Origin: "http://example.com", "X-Requested-With": "nana", "Content-Type": "application/json" }),
		body: JSON.stringify(body),
	});
	return { status: res.status, json: (await res.json()) as any };
}

const jpeg = () => new Uint8Array([0xff, 0xd8, 0xff, 0xe0, ...new Array(60).fill(7)]);

describe("public image URL", () => {
	it("accepts public HTTP(S) addresses and rejects local, private or credentialed targets", () => {
		for (const url of ["https://example.com/a.jpg", "http://8.8.8.8/a.jpg", "https://example.com./a.jpg", "http://[2001:4860:4860::8888]/a.jpg"])
			expect(parsePublicImageUrl(url)).not.toBeNull();
		for (const url of [
			"ftp://example.com/a.jpg",
			"https://user:pass@example.com/a.jpg",
			"https://example.com:8443/a.jpg",
			"http://localhost/a.jpg",
			"http://localhost./a.jpg",
			"http://intranet/a.jpg",
			"https://printer.local/a.jpg",
			"http://127.1/a.jpg",
			"http://2130706433/a.jpg",
			"http://10.0.0.1/a.jpg",
			"http://169.254.169.254/a.jpg",
			"http://172.16.0.1/a.jpg",
			"http://192.168.1.1/a.jpg",
			"http://[::1]/a.jpg",
			"http://[::ffff:127.0.0.1]/a.jpg",
			"http://[fd00::1]/a.jpg",
		])
			expect(parsePublicImageUrl(url), url).toBeNull();
	});

	it("uses the final URL filename and the sniffed image type", () => {
		expect(imageFileName(new URL("https://example.com/IMG_1.JPEG?x=1"), "image/jpeg")).toBe("IMG_1.jpg");
		expect(imageFileName(new URL("https://example.com/%E7%8C%AB"), "image/png")).toBe("猫.png");
		expect(imageFileName(new URL("https://example.com/photo.php"), "image/jpeg")).toBe("photo.jpg");
		expect(imageFileName(new URL("https://example.com/"), "image/webp")).toBe("image.webp");
		expect(imageFileName(new URL("https://example.com/.hidden"), "image/png")).toBe("hidden.png");
	});
});

describe("Worker image import", () => {
	it("follows a redirect, writes R2 and creates the same process job as an upload", async () => {
		await env.DB.prepare("INSERT INTO folders (id, parent_id, name, created_at) VALUES ('f1', NULL, 'Target', 0)").run();
		const source = "https://images.example/cat.php";
		const final = "https://cdn.example/%E7%8C%AB";
		const calls = mockOutbound({
			[source]: () => new Response(null, { status: 302, headers: { location: final } }),
			[final]: () => new Response(jpeg(), { headers: { "content-type": "application/octet-stream" } }),
		});
		const imported = await call({ url: source, folderId: "f1", tzOffsetMin: 480 });
		expect(imported).toEqual({ status: 200, json: { status: "imported", assetId: imported.json.assetId } });
		const row = await env.DB.prepare(
			`SELECT a.status, a.folder_id, a.client_mtime, a.tz_offset_min, f.original_name, f.mime, f.r2_key, f.size, j.kind, j.status AS job
			 FROM assets a JOIN asset_files f ON f.asset_id = a.id JOIN jobs j ON j.asset_id = a.id`,
		).first<Record<string, unknown>>();
		expect(row).toMatchObject({ status: "pending", folder_id: "f1", tz_offset_min: 480, original_name: "猫.jpg", mime: "image/jpeg", size: 64, kind: "process", job: "pending" });
		expect(Number(row!.client_mtime)).toBeGreaterThan(0);
		expect((await env.PHOTOS.get(row!.r2_key as string))?.size).toBe(64);
		expect(calls).toEqual([source, final]);

		const again = await call({ url: source, folderId: "f1", tzOffsetMin: 480 });
		expect(again.json.status).toBe("duplicate");
		expect(again.json.assetId).toBe(imported.json.assetId);
		expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM assets").first("n")).toBe(1);
	});

	it("rejects non-images and oversized responses without creating assets", async () => {
		const html = "https://images.example/html";
		const huge = "https://images.example/huge";
		mockOutbound({
			[html]: () => new Response("<html>not an image</html>".padEnd(64, " ")),
			[huge]: () => new Response(jpeg(), { headers: { "content-length": String(40 * 1024 ** 2 + 1) } }),
		});
		expect((await call({ url: html, tzOffsetMin: 0 })).status).toBe(415);
		expect((await call({ url: huge, tzOffsetMin: 0 })).status).toBe(413);
		expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM assets").first("n")).toBe(0);
	});

	it("does not follow redirects to private addresses", async () => {
		const source = "https://images.example/redirect";
		const calls = mockOutbound({ [source]: () => new Response(null, { status: 302, headers: { location: "http://127.0.0.1/private" } }) });
		expect((await call({ url: source, tzOffsetMin: 0 })).status).toBe(502);
		expect(calls).toEqual([source]);
	});

	it("rejects unsafe URLs and missing folders before any outbound request", async () => {
		const calls = mockOutbound({});
		expect((await call({ url: "http://127.0.0.1/a.jpg", tzOffsetMin: 0 })).status).toBe(400);
		expect((await call({ url: "https://images.example/a.jpg", folderId: "missing", tzOffsetMin: 0 })).status).toBe(404);
		expect(calls).toEqual([]);
	});

	it("stops when the cost guard has tripped", async () => {
		const url = "https://images.example/a.jpg";
		mockOutbound({ [url]: () => new Response(jpeg()) });
		await guardStub(env).trip("test");
		expect((await call({ url, tzOffsetMin: 0 })).status).toBe(503);
		expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM assets").first("n")).toBe(0);
	});
});
