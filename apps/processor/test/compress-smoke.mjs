// Run inside the processor image with libvips and ExifTool.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, rm, writeFile, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { compressTask, pixelDiff } from "../lib.mjs";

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

for (const [bands, format, interpretation] of [[4, "uchar", "srgb"], [2, "ushort", "grey16"]]) {
	test(`${interpretation}: WebP may omit opaque alpha, but a single translucent pixel must survive`, async () => {
		const dir = await mkdtemp(join(tmpdir(), "compress-"));
		try {
			const path = join(dir, "input.png");
			const raw = join(dir, "alpha.raw");
			const stride = bands * (format === "ushort" ? 2 : 1);
			const pixels = Buffer.alloc(2048 * 4 * stride, 255);
			const save = async () => {
				await writeFile(raw, pixels);
				execFileSync("vips", ["rawload", raw, path, "2048", "4", String(bands), "--format", format, "--interpretation", interpretation]);
			};
			await save();
			const { outPath } = await compressTask({ path, size: (await readFile(path)).length }, dir, {
				quality: 92, maxBytes: 1000000, maxDiff: 5,
			});
			assert.equal(Number(execFileSync("vipsheader", ["-f", "bands", outPath])), 3);
			pixels[stride - stride / bands] = 254;
			await save();
			await assert.rejects(pixelDiff(path, outPath, 2048, 4, dir), /lost its alpha channel/);
		} finally {
			await rm(dir, { recursive: true, force: true });
		}
	});
}

for (const [name, tags, expected, xmpTime] of [
	["redundant PM suffix with subseconds", ["-n", "-EXIF:DateTimeOriginal=2000:01:01 13:23:45下午", "-EXIF:SubSecTimeOriginal=42"], "42"],
	["preserve subseconds", ["-EXIF:DateTimeOriginal=2000:01:01 13:23:45", "-EXIF:SubSecTimeOriginal=42"], "42"],
	["IPTC only with time zone", ["-IPTC:DateCreated=2000:01:01", "-IPTC:TimeCreated=01:23:45-04:00"], null, "2000:01:01 01:23:45-04:00"],
	["IPTC offset missing in fractional XMP", ["-IPTC:DateCreated=2000:01:01", "-IPTC:TimeCreated=01:23:00+00:00", "-XMP-photoshop:DateCreated=2000:01:01 01:23:00.456"], null, "2000:01:01 01:23:00+00:00"],
	["different IPTC and XMP seconds", ["-IPTC:DateCreated=2000:01:01", "-IPTC:TimeCreated=01:23:00-04:00", "-XMP-photoshop:DateCreated=2000:01:01 01:23:01.456"], false],
	["equivalent UTC offsets", ["-IPTC:DateCreated=2000:01:01", "-IPTC:TimeCreated=01:23:45+00:00", "-XMP-photoshop:DateCreated=2000:01:01 01:23:45Z"], null],
	["IPTC with equivalent XMP", ["-IPTC:DateCreated=2000:01:01", "-IPTC:TimeCreated=01:23:00-04:00", "-XMP-photoshop:DateCreated=2000:01:01 01:23-04:00"], null],
	["IPTC with finer XMP precision", ["-IPTC:DateCreated=2000:01:01", "-IPTC:TimeCreated=01:23:00-04:00", "-XMP-photoshop:DateCreated=2000:01:01 01:23:00.123-04:00"], null],
	["IPTC with different XMP offset", ["-IPTC:DateCreated=2000:01:01", "-IPTC:TimeCreated=01:23:00-04:00", "-XMP-photoshop:DateCreated=2000:01:01 01:23:00-05:00"], false],
]) {
	test(name, async () => {
		const dir = await mkdtemp(join(tmpdir(), "compress-"));
		try {
			const path = join(dir, "input.jpg");
			execFileSync("vips", ["black", path, "64", "64", "--bands", "3"]);
			execFileSync("exiftool", ["-overwrite_original", ...tags, path]);
			const task = compressTask({ path, size: (await readFile(path)).length }, dir, {
				quality: 92, maxBytes: 1000000, maxDiff: 5,
			});
			if (expected === false) return await assert.rejects(task, /metadata changed: DateTimeOriginal/);
			const { outPath } = await task;
			if (xmpTime) assert.equal(execFileSync("exiftool", ["-s3", "-n", "-XMP-exif:DateTimeOriginal", outPath]).toString().trim(), xmpTime);
			if (expected) assert.equal(execFileSync("exiftool", ["-s3", "-SubSecTimeOriginal", outPath]).toString().trim(), expected);
		} finally {
			await rm(dir, { recursive: true, force: true });
		}
	});
}

test("lossless JPEG fallback compares full pixels despite decoder-specific thumbnail scaling", async () => {
	const dir = await mkdtemp(join(tmpdir(), "compress-"));
	try {
		const path = join(dir, "detail.jpg");
		const pixels = Buffer.alloc(2304 * 128 * 3);
		for (let i = 0; i < pixels.length; i++) pixels[i] = (i * 137 + (i >> 5)) & 255;
		const ppm = join(dir, "detail.ppm");
		await writeFile(ppm, Buffer.concat([Buffer.from("P6\n2304 128\n255\n"), pixels]));
		execFileSync("vips", ["copy", ppm, path]);
		const steps = [];
		const { outPath } = await compressTask({ path, size: (await readFile(path)).length }, dir, {
			quality: 92, maxBytes: 1000000, maxDiff: 0, onStep: (step) => steps.push(step),
		});
		assert.equal(steps.filter((step) => step === "verify").length, 2);
		assert.ok((await pixelDiff(path, outPath, 2304, 128, dir)) > 0);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

test("preserve independent XMP subsecond values even if they disagree", async () => {
	const dir = await mkdtemp(join(tmpdir(), "compress-"));
	try {
		const path = join(dir, "input.jpg");
		const xmp = join(dir, "metadata.xmp");
		await writeFile(xmp, `<x:xmpmeta xmlns:x="adobe:ns:meta/">
			<rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">
				<rdf:Description rdf:about="" xmlns:exif="http://ns.adobe.com/exif/1.0/"
					xmlns:photoshop="http://ns.adobe.com/photoshop/1.0/"
					exif:SubSecTimeOriginal="042" photoshop:DateCreated="2000-01-01T01:23:00.456"/>
			</rdf:RDF></x:xmpmeta>`);
		execFileSync("vips", ["black", path, "64", "64", "--bands", "3"]);
		execFileSync("exiftool", ["-overwrite_original", "-IPTC:DateCreated=2000:01:01", "-IPTC:TimeCreated=01:23:00", `-XMP<=${xmp}`, path]);
		const { outPath } = await compressTask({ path, size: (await readFile(path)).length }, dir, {
			quality: 92, maxBytes: 1000000, maxDiff: 5, maxEdge: 32,
		});
		const tags = execFileSync("exiftool", ["-n", "-s3", "-SubSecTimeOriginal", "-XMP:DateCreated", outPath]).toString().trim();
		assert.equal(tags, "042\n2000:01:01 01:23:00.456");
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});
