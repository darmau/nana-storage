import type { MaskStroke } from "@nana/shared";
import { describe, expect, it } from "vitest";
import * as web from "./inpaint";
// 容器版（唯一事实来源）：vitest 跑在 node 里，直接加载 .mjs 对比同一套几何。
// 从 apps/web/src/viewer 上三级到 apps/，再进 processor。.mjs 没有类型声明，用 any 对比。
// @ts-expect-error 容器版没有类型声明
import * as node from "../../../processor/mask.mjs";

/** 大区域（896² 四瓦片）两边对比超过默认 5s，统一放宽到 60s。 */
const itLong = (name: string, fn: () => void) => it(name, fn, 60_000);

/** 浮点数组对比：全量最大差 + 抽样 toBeCloseTo（全量逐点 expect 太慢）。 */
const closeArray = (a: ArrayLike<number>, b: ArrayLike<number>, precision = 6) => {
	expect(a.length).toBe(b.length);
	let max = 0;
	for (let i = 0; i < a.length; i++) max = Math.max(max, Math.abs(a[i]! - b[i]!));
	expect(max).toBeLessThan(0.5 * 10 ** -precision);
	const step = Math.max(1, Math.floor(a.length / 64));
	for (let i = 0; i < a.length; i += step) expect(a[i]).toBeCloseTo(b[i]!, precision);
};

/** 确定性的 8 位 RGB 测试图案。 */
const rgbOf = (tw: number, th: number) => {
	const px = new Uint8Array(tw * th * 3);
	for (let i = 0; i < px.length; i++) px[i] = (i * 7 + 13) % 256;
	return px;
};

/** 模拟一块瓦片的模型输出（[1,3,512,512]，0–1）。 */
const tileOut = (seed: number) => {
	const d = new Float32Array(3 * web.MASK_TILE * web.MASK_TILE);
	for (let i = 0; i < d.length; i++) d[i] = ((i * seed) % 97) / 97;
	return d;
};

/** 两边跑同一条几何管线，逐步对比。 */
const comparePipeline = (W: number, H: number, strokes: MaskStroke[]) => {
	const [mw, mh] = web.maskRasterSize(W, H);
	expect([mw, mh]).toEqual(node.maskRasterSize(W, H));
	const wmask = web.rasterizeMask(strokes, mw, mh);
	expect(wmask).toEqual(node.rasterizeMask(strokes, mw, mh));
	const bbox = web.maskBBox(wmask, mw, mh);
	expect(bbox).toEqual(node.maskBBox(wmask, mw, mh));
	if (!bbox) return;
	const region = web.regionFor(bbox, mw, mh);
	expect(region).toEqual(node.regionFor(bbox, mw, mh));
	const [tw, th] = web.regionScale(region.w, region.h);
	expect([tw, th]).toEqual(node.regionScale(region.w, region.h));
	const wlocal = web.localStrokes(strokes, region, mw, mh);
	const nlocal = node.localStrokes(strokes, region, mw, mh);
	expect(wlocal.length).toBe(nlocal.length);
	for (let i = 0; i < wlocal.length; i++) {
		expect(wlocal[i]!.r).toBeCloseTo(nlocal[i].r, 9);
		closeArray(wlocal[i]!.p, nlocal[i].p, 9);
	}
	const wtmask = web.rasterizeMask(wlocal, tw, th);
	expect(wtmask).toEqual(node.rasterizeMask(nlocal, tw, th));
	const px = rgbOf(tw, th);
	const wplan = web.tilePlan(tw, th);
	expect(wplan).toEqual(node.tilePlan(tw, th));
	const wfill = new Float32Array(tw * th * 3);
	const wwsum = new Float32Array(tw * th);
	const nfill = new Float32Array(tw * th * 3);
	const nwsum = new Float32Array(tw * th);
	wplan.forEach((tile, k) => {
		const winput = web.packTile(px, tw, th, wtmask, tile);
		closeArray(winput, node.packTile(px, tw, th, wtmask, tile), 6);
		const out = tileOut(k + 1);
		web.accumulateTile(wfill, wwsum, out, tw, th, tile);
		node.accumulateTile(nfill, nwsum, out, tw, th, tile);
	});
	closeArray(wfill, nfill, 3);
	closeArray(wwsum, nwsum, 6);
	expect(web.fillPixels(wfill, wwsum)).toEqual(node.fillPixels(nfill, nwsum));
};

describe("和容器版 mask.mjs 的几何一致性", () => {
	it("常数一致", () => {
		expect(web.MASK_TILE).toBe(node.MASK_TILE);
		expect(web.REGION_MAX).toBe(node.REGION_MAX);
	});

	it("极小蒙版（单点 r=0.002）", () => {
		comparePipeline(1600, 1200, [{ r: 0.002, p: [0.3, 0.4] }]);
	});

	itLong("整图蒙版", () => {
		comparePipeline(1200, 900, [{ r: 0.25, p: [0.2, 0.2, 0.8, 0.2, 0.8, 0.8, 0.2, 0.8, 0.2, 0.2] }]);
	});

	itLong("非方形", () => {
		comparePipeline(900, 3000, [{ r: 0.03, p: [0.5, 0.1, 0.5, 0.9] }]);
		comparePipeline(3000, 900, [{ r: 0.03, p: [0.1, 0.5, 0.9, 0.5] }]);
	});

	itLong("多笔画分散两角", () => {
		comparePipeline(2000, 1500, [
			{ r: 0.02, p: [0.03, 0.04, 0.08, 0.09] },
			{ r: 0.02, p: [0.93, 0.9, 0.97, 0.96] },
		]);
	});

	it("小图不放大", () => {
		comparePipeline(300, 200, [{ r: 0.05, p: [0.5, 0.5] }]);
	});

	// 区域长边恰好 512 / 896 / 513 / 897：包围盒贴边铺满，regionFor 收进图片后就是这些尺寸
	for (const edge of [512, 896, 513, 897]) {
		itLong(`区域长边恰好 ${edge}`, () => {
			const bbox = { x: 0, y: 0, w: edge, h: edge };
			const region = web.regionFor(bbox, edge, edge);
			expect(region).toEqual({ x: 0, y: 0, w: edge, h: edge });
			expect(region).toEqual(node.regionFor(bbox, edge, edge));
			const [tw, th] = web.regionScale(edge, edge);
			expect([tw, th]).toEqual(node.regionScale(edge, edge));
			const px = rgbOf(tw, th);
			const mask = new Uint8Array(tw * th);
			for (let y = 0; y < th; y++) for (let x = 0; x < tw; x++) if ((x + y) % 3 === 0) mask[y * tw + x] = 255;
			const wplan = web.tilePlan(tw, th);
			expect(wplan).toEqual(node.tilePlan(tw, th));
			expect(wplan.length).toBeLessThanOrEqual(4);
			const wfill = new Float32Array(tw * th * 3);
			const wwsum = new Float32Array(tw * th);
			const nfill = new Float32Array(tw * th * 3);
			const nwsum = new Float32Array(tw * th);
			wplan.forEach((tile, k) => {
				closeArray(web.packTile(px, tw, th, mask, tile), node.packTile(px, tw, th, mask, tile), 6);
				const out = tileOut(k + 3);
				web.accumulateTile(wfill, wwsum, out, tw, th, tile);
				node.accumulateTile(nfill, nwsum, out, tw, th, tile);
			});
			closeArray(wfill, nfill, 3);
			closeArray(wwsum, nwsum, 6);
			expect(web.fillPixels(wfill, wwsum)).toEqual(node.fillPixels(nfill, nwsum));
		});
	}

	it("regionFor 边距与收边", () => {
		const cases: [{ x: number; y: number; w: number; h: number }, number, number][] = [
			[{ x: 100, y: 50, w: 40, h: 30 }, 1024, 768],
			[{ x: 900, y: 700, w: 200, h: 100 }, 1024, 768],
			[{ x: 0, y: 0, w: 1, h: 1 }, 1024, 768],
			[{ x: 500, y: 300, w: 400, h: 200 }, 1024, 768],
		];
		for (const [bbox, w, h] of cases) expect(web.regionFor(bbox, w, h)).toEqual(node.regionFor(bbox, w, h));
	});
});

describe("feather 权重和恒为 1", () => {
	const sizes: [number, number][] = [
		[1, 1],
		[7, 300],
		[512, 512],
		[513, 513],
		[896, 896],
		[897, 897],
		[896, 300],
		[513, 200],
		[300, 896],
		[640, 480],
	];
	for (const [tw, th] of sizes) {
		itLong(`${tw}×${th}`, () => {
			const ones = new Float32Array(3 * web.MASK_TILE * web.MASK_TILE).fill(0.5);
			const wfill = new Float32Array(tw * th * 3);
			const wwsum = new Float32Array(tw * th);
			const nfill = new Float32Array(tw * th * 3);
			const nwsum = new Float32Array(tw * th);
			for (const tile of web.tilePlan(tw, th)) {
				web.accumulateTile(wfill, wwsum, ones, tw, th, tile);
				node.accumulateTile(nfill, nwsum, ones, tw, th, tile);
			}
			let min = Infinity;
			let max = -Infinity;
			for (let i = 0; i < tw * th; i++) {
				min = Math.min(min, wwsum[i]!);
				max = Math.max(max, wwsum[i]!);
			}
			expect(min).toBeCloseTo(1, 5);
			expect(max).toBeCloseTo(1, 5);
			closeArray(wwsum, nwsum, 6);
			// 全 0.5 的输出累加后应当还是 0.5（权重和为 1 的直接推论）；127.5 四舍五入，浮点误差允许 127/128
			const px = web.fillPixels(wfill, wwsum);
			for (let i = 0; i < px.length; i += Math.max(1, Math.floor(px.length / 64))) {
				expect(px[i]).toBeGreaterThanOrEqual(127);
				expect(px[i]).toBeLessThanOrEqual(128);
			}
			expect(px).toEqual(node.fillPixels(nfill, nwsum));
		});
	}
});

describe("packTile 语义", () => {
	it("蒙版处 RGB 为 0、第 4 通道为 1；越界取边缘像素", () => {
		const tw = 3;
		const th = 2;
		const px = rgbOf(tw, th);
		const mask = new Uint8Array(tw * th);
		mask[4] = 255; // (1,1)
		const T = web.MASK_TILE;
		const plane = T * T;
		const out = web.packTile(px, tw, th, mask, { x: 0, y: 0 });
		expect(out).toEqual(node.packTile(px, tw, th, mask, { x: 0, y: 0 }));
		let bad = 0;
		for (let y = 0; y < T; y++) {
			for (let x = 0; x < T; x++) {
				const sx = Math.min(tw - 1, x);
				const sy = Math.min(th - 1, y);
				const o = sy * tw + sx;
				const i = y * T + x;
				const m = mask[o] ? 1 : 0;
				if (out[3 * plane + i] !== m) bad++;
				for (let c = 0; c < 3; c++) {
					// 蒙版处置 0；其余是边缘 clamp 后的源像素（越界区域重复边缘像素）。
					// out 是 float32，和 float64 的 px/255 比较要先 fround
					if (out[c * plane + i] !== (m ? 0 : Math.fround(px[o * 3 + c]! / 255))) bad++;
				}
			}
		}
		expect(bad).toBe(0);
		// 右下角（远超区域）取的是区域右下角的边缘像素
		const last = (T - 1) * T + (T - 1);
		const edge = (th - 1) * tw + (tw - 1);
		for (let c = 0; c < 3; c++) expect(out[c * plane + last]).toBe(Math.fround(px[edge * 3 + c]! / 255));
	});
});