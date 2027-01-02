// Run in the processor image alongside compress-smoke.mjs.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { spawn } from "node:child_process";
import test from "node:test";

test("one source produces ordered, independently verified JPEGs over HTTP", async (t) => {
	const server = spawn(process.execPath, ["server.mjs"], { stdio: "inherit" });
	t.after(() => server.kill());
	const url = "http://127.0.0.1:8080";
	for (let i = 0; i < 60; i++) {
		if (await fetch(url + "/health").then((r) => r.ok, () => false)) break;
		await new Promise((resolve) => setTimeout(resolve, 100));
	}
	const source = await readFile(new URL("fixtures/photo.jpg", import.meta.url));
	const digest = (b) => createHash("sha256").update(b).digest("hex");
	const parts = Array.from({ length: 10 }, (_, i) => ({ from: i / 10, to: (i + 1) / 10 }));
	for (const op of [
		{ mode: "split", direction: "vertical", pieces: parts },
		{ mode: "split", direction: "horizontal", pieces: [{ from: 0, to: 0.25 }, { from: 0.5, to: 1 }] },
		{ mode: "stitch", direction: "vertical" },
	]) {
		const inputs = op.mode === "stitch" ? [source, source] : [source];
		const res = await fetch(url + "/tasks/compose", {
			method: "POST",
			headers: {
				"x-inputs": JSON.stringify(inputs.map((b) => ({ size: b.length, kind: "image", rotation: 90 }))),
				"x-op": JSON.stringify(op), "x-quality": "92", "x-max-pixels": "150000000", "x-max-edge": "65000",
			},
			body: Buffer.concat(inputs),
		});
		if (!res.ok) assert.fail(await res.text());
		const bytes = Buffer.from(await res.arrayBuffer());
		let offset = Number(res.headers.get("x-json-length"));
		const meta = JSON.parse(bytes.subarray(0, offset));
		assert.deepEqual(meta.inputs.map((f) => f.sha256), inputs.map(digest));
		assert.equal(meta.outputs.length, op.pieces?.length ?? 1);
		for (const out of meta.outputs) {
			const jpeg = bytes.subarray(offset, offset + out.size);
			assert.equal(jpeg.readUInt16BE(), 0xffd8);
			assert.equal(digest(jpeg), out.sha256);
			offset += out.size;
		}
		assert.equal(offset, bytes.length);
		if (op.direction === "horizontal") assert.ok(Math.abs(meta.outputs[0].width * 2 - meta.outputs[1].width) <= 2);
	}
});
