import assert from "node:assert/strict";
import http from "node:http";
import { test } from "node:test";
import { Api, Auth, normalizeSite } from "../client.mjs";

test("site must be https, except local development hosts", () => {
	assert.equal(normalizeSite("https://photos.example.com/settings"), "https://photos.example.com");
	assert.equal(normalizeSite(" https://Photos.Example.com "), "https://photos.example.com");
	assert.equal(normalizeSite("http://photos.example.com"), null);
	assert.equal(normalizeSite("http://localhost:8787"), "http://localhost:8787");
	assert.equal(normalizeSite("http://host.docker.internal:8787"), "http://host.docker.internal:8787");
	assert.equal(normalizeSite("javascript:alert(1)"), null);
	assert.equal(normalizeSite(""), null);
});


async function localServer(t, handler) {
	const server = http.createServer(handler);
	await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
	t.after(() => {
		server.closeAllConnections();
		return new Promise((resolve) => server.close(resolve));
	});
	return `http://127.0.0.1:${server.address().port}`;
}

test("allows six binary PUTs across callers without blocking ordinary requests", async (t) => {
	let uploads = 0;
	let maxUploads = 0;
	const site = await localServer(t, (req, res) => {
		req.resume();
		req.on("end", () => {
			const uploading = req.method === "PUT";
			if (uploading) {
				uploads++;
				maxUploads = Math.max(maxUploads, uploads);
			}
			setTimeout(() => {
				if (uploading) uploads--;
				res.setHeader("content-type", "application/json");
				res.end(JSON.stringify({ ok: true }));
			}, 15);
		});
	});
	const api = new Api(site, new Auth(site));
	await Promise.all([
		...Array.from({ length: 7 }, (_, i) => api.request(`/uploads/${i + 1}/parts/1`, { method: "PUT", body: Buffer.alloc(10) })),
		api.request("/device/queue"),
	]);
	assert.equal(maxUploads, 6);
});

test("cancels a binary PUT while it is waiting for the upload slot", async (t) => {
	let release;
	let calls = 0;
	const site = await localServer(t, (req, res) => {
		calls++;
		req.resume();
		req.on("end", () => {
			release = () => {
				res.setHeader("content-type", "application/json");
				res.end(JSON.stringify({ ok: true }));
			};
		});
	});
	const api = new Api(site, new Auth(site), 1);
	const first = api.request("/uploads/1/parts/1", { method: "PUT", body: Buffer.alloc(10) });
	while (!release) await new Promise((resolve) => setTimeout(resolve, 5));
	const controller = new AbortController();
	const second = api.request("/uploads/2/parts/1", { method: "PUT", body: Buffer.alloc(10), signal: controller.signal });
	controller.abort();
	await assert.rejects(second, /cancelled/);
	release();
	await first;
	assert.equal(calls, 1);
});

test("concurrent token checks share one refresh", async () => {
	const auth = new Auth("https://example.com");
	let calls = 0;
	auth.readToken = async () => { calls++; return null; };
	await Promise.all(Array.from({ length: 16 }, () => auth.getToken()));
	assert.equal(calls, 1);
});
