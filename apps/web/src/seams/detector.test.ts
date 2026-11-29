import { describe, expect, it } from "vitest";
import { extractSeamFeature, findHorizontalPairs, scoreSeam, type RgbPixels } from "./detector";

function picture(width: number, height: number, variant = 0, noise = 0): RgbPixels {
	const data = new Uint8Array(width * height * 4);
	let seed = 12345 + variant * 7919;
	const random = () => {
		seed = (seed * 1664525 + 1013904223) >>> 0;
		return (seed / 2 ** 32 - 0.5) * noise;
	};
	for (let y = 0; y < height; y++) {
		for (let x = 0; x < width; x++) {
			const p = (y * width + x) * 4;
			data[p] = Math.max(0, Math.min(255, 128 + 70 * Math.sin(x * 0.035 + y * 0.011 + variant) + 30 * Math.cos(y * 0.09) + random()));
			data[p + 1] = Math.max(0, Math.min(255, 110 + 60 * Math.cos(x * 0.02 - y * 0.018 + variant * 2) + 40 * Math.sin((x + y) * 0.04) + random()));
			data[p + 2] = Math.max(0, Math.min(255, 150 + 50 * Math.sin(x * 0.025 + variant * 3) + 25 * Math.cos(y * 0.06) + random()));
			data[p + 3] = 255;
		}
	}
	return { data, width, height };
}

function crop(source: RgbPixels, x0: number, x1: number, noise = 0): RgbPixels {
	const width = x1 - x0;
	const out = new Uint8Array(width * source.height * 4);
	let seed = 98765 + x0;
	for (let y = 0; y < source.height; y++) {
		for (let x = 0; x < width; x++) {
			const from = (y * source.width + x0 + x) * 4;
			const to = (y * width + x) * 4;
			seed = (seed * 1664525 + 1013904223) >>> 0;
			const n = (seed / 2 ** 32 - 0.5) * noise;
			out[to] = Math.max(0, Math.min(255, source.data[from]! + n));
			out[to + 1] = Math.max(0, Math.min(255, source.data[from + 1]! + n));
			out[to + 2] = Math.max(0, Math.min(255, source.data[from + 2]! + n));
			out[to + 3] = 255;
		}
	}
	return { data: out, width, height: source.height };
}

function resize(source: RgbPixels, width: number, height: number): RgbPixels {
	const out = new Uint8Array(width * height * 4);
	for (let y = 0; y < height; y++) {
		const sy = Math.min(source.height - 1, Math.floor((y * source.height) / height));
		for (let x = 0; x < width; x++) {
			const sx = Math.min(source.width - 1, Math.floor((x * source.width) / width));
			const from = (sy * source.width + sx) * 4;
			const to = (y * width + x) * 4;
			out.set(source.data.subarray(from, from + 4), to);
		}
	}
	return { data: out, width, height };
}

const feature = (id: string, pixels: RgbPixels) => extractSeamFeature(id, 1, pixels);

describe("水平接缝检测", () => {
	it("提取固定长度的左右边缘", () => {
		const f = feature("a", picture(300, 200));
		expect(f.left.length).toBe(128 * 8 * 3);
		expect(f.right.length).toBe(128 * 8 * 3);
		expect(f.leftCoarse.length).toBe(16 * 3);
	});

	it("把同一张图的两半排在首位，而且方向正确", () => {
		const source = picture(520, 360);
		const left = feature("left", crop(source, 0, 263));
		const right = feature("right", crop(source, 263, 520));
		const other = picture(260, 360, 2);
		const pairs = findHorizontalPairs([feature("other-a", other), right, feature("other-b", picture(240, 360, 5)), left]);
		expect(pairs[0]).toMatchObject({ leftId: "left", rightId: "right" });
		expect(pairs[0]!.score).toBeGreaterThan(0.8);
		expect(scoreSeam(left.right, right.left).score).toBeGreaterThan(scoreSeam(right.right, left.left).score);
	});

	it("容忍独立缩放和压缩噪声", () => {
		const source = picture(600, 400);
		const left = resize(crop(source, 0, 287, 8), 230, 314);
		const right = resize(crop(source, 287, 600, 8), 250, 320);
		const pairs = findHorizontalPairs([feature("right", right), feature("left", left)]);
		expect(pairs[0]).toMatchObject({ leftId: "left", rightId: "right" });
		expect(pairs[0]!.score).toBeGreaterThan(0.62);
	});

	it("不因为纯色边缘颜色相近就配对", () => {
		const solid = (rgb: [number, number, number]): RgbPixels => {
			const data = new Uint8Array(200 * 240 * 4);
			for (let p = 0; p < data.length; p += 4) data.set([...rgb, 255], p);
			return { data, width: 200, height: 240 };
		};
		const pairs = findHorizontalPairs([feature("a", solid([180, 190, 200])), feature("b", solid([181, 190, 201]))]);
		expect(pairs).toEqual([]);
	});

	it("高度差过大的照片不进入候选", () => {
		const source = picture(500, 400);
		const pairs = findHorizontalPairs([
			feature("left", resize(crop(source, 0, 250), 200, 300)),
			feature("right", resize(crop(source, 250, 500), 200, 400)),
		]);
		expect(pairs).toEqual([]);
	});
});
