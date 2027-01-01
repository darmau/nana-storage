// Run inside the processor image with libvips and ExifTool.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, rm, writeFile, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { compressTask } from "../lib.mjs";

for (const maxEdge of [0, 128]) {
	test(`fine red/blue stripes, maxEdge=${maxEdge}`, async () => {
		const dir = await mkdtemp(join(tmpdir(), "compress-"));
		try {
			const ppm = join(dir, "stripes.ppm");
			const path = join(dir, "input.png");
			const pixels = Buffer.alloc(256 * 256 * 3);
			for (let i = 0; i < 256 * 256; i++) pixels[3 * i + (i % 2) * 2] = 255;
			await writeFile(ppm, Buffer.concat([Buffer.from("P6\n256 256\n255\n"), pixels]));
			execFileSync("vips", ["copy", ppm, path]);
			const steps = [];
			const { body, outPath } = await compressTask({ path, size: (await readFile(path)).length }, dir, {
				quality: 92, maxBytes: 1000000, maxDiff: 5, maxEdge, onStep: (step) => steps.push(step),
			});
			assert.equal(body.out.width, maxEdge || 256);
			assert.equal(body.out.height, maxEdge || 256);
			assert.equal(body.out.size, (await readFile(outPath)).length);
			assert.equal(steps.filter((s) => s === "verify").length, maxEdge ? 1 : 2);
		} finally {
			await rm(dir, { recursive: true, force: true });
		}
	});
}
