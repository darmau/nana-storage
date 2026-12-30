// Run inside the processor image with test/fixtures mounted at /fixtures.
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createReadStream } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { run, saveInput, transcodeTask, deriveTask } from "/app/lib.mjs";

const dir = await mkdtemp(join(tmpdir(), "media-"));
try {
	const source = "/fixtures/video.mov";
	const input = await saveInput(createReadStream(source), join(dir, "input.mov"));
	const result = await transcodeTask(input, dir, { timeoutMs: 120_000 });
	assert.equal(result.body.verified, true);
	assert.ok(result.body.out.size > 0);
	const check = await saveInput(createReadStream(result.outPath), join(dir, "verify.mp4"));
	for (const key of ["size", "sha256", "crc32"]) assert.equal(check[key], result.body.out[key]);
	console.log("HEVC encode, decode and checksums passed");
	await writeFile(join(dir, "sub.srt"), "1\n00:00:00,000 --> 00:00:01,000\ntest\n");
	for (const [name, args] of [
		["multi", ["-map", "0:v", "-map", "0:a", "-map", "0:a", "-c", "copy"]],
		["hdr", ["-c", "copy", "-bsf:v", "hevc_metadata=transfer_characteristics=16"]],
		["sub", ["-i", join(dir, "sub.srt"), "-map", "0:v", "-map", "0:a", "-map", "1:s", "-c", "copy"]],
	]) {
		const path = join(dir, name + ".mkv");
		await run("ffmpeg", ["-v", "error", "-i", source, ...args, path]);
		const skipped = await transcodeTask({ path }, dir, { timeoutMs: 30_000 });
		assert.equal(skipped.outPath, null);
		console.log(name, "original retained");
	}
	const photo = await saveInput(createReadStream("/fixtures/photo.heic"), join(dir, "photo.heic"));
	const resultPhoto = await deriveTask(photo, dir, { kind: "image", mode: "skip" });
	assert.ok(resultPhoto.previewPath);
	console.log("HEIC preview passed");
} finally {
	await rm(dir, { recursive: true, force: true });
}
