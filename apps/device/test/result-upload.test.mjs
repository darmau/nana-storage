import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { uploadResult } from "../result-upload.mjs";

async function fixture(bytes) {
	const dir = await mkdtemp(join(tmpdir(), "nana-result-upload-"));
	const path = join(dir, "result");
	await writeFile(path, Buffer.alloc(bytes, 7));
	return { dir, path };
}

function recorder(calls) {
	return async (path, opts = {}) => {
		calls.push({ path, method: opts.method ?? "GET", json: opts.json, bytes: opts.body?.length });
		if (path.includes("/mpu?") && opts.method === "POST") return { uploadId: "upload 1", partBytes: 20 * 1024 ** 2 };
		if (/\/mpu\/[^/]+\/\d+\?/.test(path)) return { partNumber: calls.filter((c) => c.method === "PUT").length, etag: `etag-${calls.length}` };
		return { ok: true };
	};
}

test("small results use one PUT", async () => {
	const { dir, path } = await fixture(4 * 1024 ** 2);
	try {
		const calls = [];
		await uploadResult(recorder(calls), "/device/jobs/J", "t=123", "compressed", "oa/A/result", path);
		assert.equal(calls.length, 1);
		assert.equal(calls[0].method, "PUT");
		assert.equal(calls[0].bytes, 4 * 1024 ** 2);
		assert.ok(!calls[0].path.includes("/mpu"));
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

test("large results are retriable in 5 MiB parts even with an older 20 MiB server plan", async () => {
	const bytes = 12 * 1024 ** 2;
	const { dir, path } = await fixture(bytes);
	try {
		const calls = [];
		await uploadResult(recorder(calls), "/device/jobs/J", "t=123", "compressed", "oa/A/result", path);
		const init = calls.find((c) => c.path.includes("/mpu?"));
		assert.deepEqual(init.json, { size: bytes });
		const parts = calls.filter((c) => c.method === "PUT");
		assert.deepEqual(parts.map((c) => c.bytes), [5 * 1024 ** 2, 5 * 1024 ** 2, 2 * 1024 ** 2]);
		assert.deepEqual(parts.map((c) => c.path.match(/\/(\d+)\?/)[1]), ["1", "2", "3"]);
		const complete = calls.at(-1);
		assert.ok(complete.path.includes("/mpu/upload%201/complete"));
		assert.equal(complete.json.parts.length, 3);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});
