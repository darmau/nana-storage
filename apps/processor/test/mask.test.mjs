/**
 * mask.mjs 的纯 JS 单元测试（不需要模型 / vips）：node --test test/
 * 几何（区域、瓦片、feather、打包）是容器和前端共用的约定，前端有对应的一致性测试（apps/web/src/viewer/inpaint.test.ts）。
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import {
	MASK_TILE,
	REGION_MAX,
	accumulateTile,
	fillPixels,
	localStrokes,
	maskBBox,
	maskRasterSize,
	netpbm,
	packTile,
	parseMask,
	rasterizeMask,
	regionFor,
	regionScale,
	tilePlan,
} from "../mask.mjs";

/** 和 shared 的 encodeMask 一样的编码（这里手写一笔，避免测试依赖 shared 的构建）。 */
function encode(strokes) {
	const words = [1, strokes.length];
	for (const s of strokes) {
		words.push(Math.round(s.r * 65535), s.p.length / 2);
		for (const v of s.p) words.push(Math.round(v * 65535));
	}
	const bytes = Buffer.alloc(words.length * 2);
	words.forEach((w, i) => bytes.writeUInt16LE(w, i * 2));
	return bytes.toString("base64url");
}

test("parseMask round-trips and rejects bad input", () => {
	const s = [{ r: 0.05, p: [0.1, 0.2, 0.3, 0.4] }];
	const decoded = parseMask(encode(s));
	assert.equal(decoded.length, 1);
	assert.ok(Math.abs(decoded[0].r - 0.05) < 1e-4);
	assert.equal(decoded[0].p.length, 4);
	assert.equal(parseMask(""), null);
	assert.equal(parseMask(null), null);
	assert.throws(() => parseMask("!!!"));
	assert.throws(() => parseMask(Buffer.from([1, 0, 0, 0]).toString("base64url"))); // 0 笔
});

test("rasterizeMask covers capsule interiors, not exteriors", () => {
	const m = rasterizeMask([{ r: 0.1, p: [0.5, 0.5] }], 100, 100);
	assert.equal(m[50 * 100 + 50], 255); // 圆心
	assert.equal(m[50 * 100 + 55], 255); // 半径 10 内
	assert.equal(m[50 * 100 + 70], 0); // 半径外
	assert.equal(m[0], 0);
});

test("rasterizeMask multi-point strokes connect consecutive points (x,y pairs)", () => {
	// 一笔竖线：(0.2,0.2) → (0.2,0.8)，半径 0.05（5px）。终点 y 必须用 p[i+1]，不是 p[i]。
	const m = rasterizeMask([{ r: 0.05, p: [0.2, 0.2, 0.2, 0.8] }], 100, 100);
	assert.equal(m[20 * 100 + 20], 255); // 起点
	assert.equal(m[50 * 100 + 20], 255); // 中段
	assert.equal(m[80 * 100 + 20], 255); // 终点
	assert.equal(m[20 * 100 + 80], 0); // 无关位置
	assert.equal(m[80 * 100 + 80], 0);
	// 旧 typo（终点 y 用了 p[i]）会把这笔退化成起点处的一个圆点，中段 / 终点断言能抓住
	// 折线两段都画出来
	const m2 = rasterizeMask([{ r: 0.04, p: [0.1, 0.1, 0.9, 0.1, 0.9, 0.9] }], 100, 100);
	assert.equal(m2[10 * 100 + 50], 255); // 第一段中点
	assert.equal(m2[50 * 100 + 90], 255); // 第二段中点
	assert.equal(m2[50 * 100 + 50], 0); // 折线内部不填充
});

test("maskBBox and regionFor: margin, clamping, empty mask", () => {
	assert.equal(maskBBox(new Uint8Array(100), 10, 10), null);
	const m = new Uint8Array(100 * 100);
	m[50 * 100 + 40] = 255;
	m[60 * 100 + 70] = 255;
	const bbox = maskBBox(m, 100, 100);
	assert.deepEqual(bbox, { x: 40, y: 50, w: 31, h: 11 });
	const reg = regionFor(bbox, 100, 100);
	// 边距 max(8, 0.25*31) = 8
	assert.deepEqual(reg, { x: 32, y: 42, w: 47, h: 27 });
	// 贴边的包围盒收进图片
	const edge = regionFor({ x: 0, y: 0, w: 100, h: 100 }, 100, 100);
	assert.deepEqual(edge, { x: 0, y: 0, w: 100, h: 100 });
});

test("regionScale never upscales and caps the long edge at REGION_MAX", () => {
	assert.deepEqual(regionScale(4000, 3000), [REGION_MAX, Math.round((3000 * REGION_MAX) / 4000)]);
	assert.deepEqual(regionScale(100, 50), [100, 50]);
	assert.deepEqual(regionScale(REGION_MAX, 100), [REGION_MAX, 100]);
	const [w, h] = regionScale(900, 2000);
	assert.ok(Math.max(w, h) <= REGION_MAX);
});

test("tilePlan: at most 4 tiles, covering the whole region", () => {
	for (const [tw, th] of [[1, 1], [100, 50], [512, 512], [513, 800], [896, 896], [896, 100], [300, 896]]) {
		const tiles = tilePlan(tw, th);
		assert.ok(tiles.length <= 4, `${tw}x${th} -> ${tiles.length}`);
		// 每个像素至少被一块瓦片盖住
		const covered = new Uint8Array(tw * th);
		for (const t of tiles)
			for (let y = t.y; y < Math.min(th, t.y + MASK_TILE); y++)
				for (let x = t.x; x < Math.min(tw, t.x + MASK_TILE); x++) covered[y * tw + x] = 1;
		assert.ok(covered.every((v) => v === 1), `${tw}x${th} not covered`);
	}
	assert.deepEqual(tilePlan(512, 512), [{ x: 0, y: 0 }]);
	assert.deepEqual(tilePlan(896, 896), [{ x: 0, y: 0 }, { x: 384, y: 0 }, { x: 0, y: 384 }, { x: 384, y: 384 }]);
});

test("feather weights sum to 1 everywhere (accumulate all-ones output)", () => {
	for (const [tw, th] of [[100, 60], [512, 512], [600, 896], [896, 896], [513, 700]]) {
		const fill = new Float32Array(tw * th * 3);
		const wsum = new Float32Array(tw * th);
		const ones = new Float32Array(3 * MASK_TILE * MASK_TILE).fill(1);
		for (const t of tilePlan(tw, th)) accumulateTile(fill, wsum, ones, tw, th, t);
		for (let i = 0; i < wsum.length; i++) assert.ok(Math.abs(wsum[i] - 1) < 1e-5, `${tw}x${th} wsum[${i}]=${wsum[i]}`);
		const px = fillPixels(fill, wsum);
		assert.ok(px.every((v) => v === 255));
	}
});

test("packTile: masked RGB zeroed, mask channel binary, edge clamp outside region", () => {
	const tw = 60, th = 40;
	const px = new Uint8Array(tw * th * 3).fill(200);
	const mask = new Uint8Array(tw * th);
	mask[10 * tw + 10] = 255;
	const input = packTile(px, tw, th, mask, { x: 0, y: 0 });
	assert.equal(input.length, 4 * MASK_TILE * MASK_TILE);
	const plane = MASK_TILE * MASK_TILE;
	const i = 10 * MASK_TILE + 10;
	assert.equal(input[3 * plane + i], 1);
	assert.equal(input[i], 0); // 蒙版处 RGB 置 0
	const j = 5 * MASK_TILE + 5;
	assert.equal(input[3 * plane + j], 0);
	assert.ok(Math.abs(input[j] - 200 / 255) < 1e-6);
	// 区域外（x >= tw）取边缘像素，蒙版为 0
	const k = 5 * MASK_TILE + (tw + 10);
	assert.equal(input[3 * plane + k], 0);
	assert.ok(Math.abs(input[k] - 200 / 255) < 1e-6);
});

test("localStrokes maps coordinates and radius into region space", () => {
	const strokes = [{ r: 0.05, p: [0.5, 0.5] }];
	const region = { x: 100, y: 200, w: 400, h: 300 };
	const [local] = localStrokes(strokes, region, 1000, 800);
	// 点：(0.5*1000-100)/400 = 1.0, (0.5*800-200)/300 = 2/3
	assert.ok(Math.abs(local.p[0] - 1) < 1e-9);
	assert.ok(Math.abs(local.p[1] - 2 / 3) < 1e-9);
	// 半径：0.05 * max(1000,800)/max(400,300) = 0.125
	assert.ok(Math.abs(local.r - 0.125) < 1e-9);
	// 在区域上栅格化：圆心落在区域坐标 (1.0, 2/3) 处（区域外），半径 0.125*400=50px
	const m = rasterizeMask([local], 400, 300);
	assert.equal(m[200 * 400 + 399], 255); // 靠近右边缘 x=400, y=200
	assert.equal(m[0], 0);
});

test("maskRasterSize and netpbm headers", () => {
	assert.deepEqual(maskRasterSize(4000, 3000), [1024, 768]);
	assert.deepEqual(maskRasterSize(100, 50), [100, 50]);
	const ppm = netpbm(new Uint8Array(6), 2, 1, 3);
	assert.ok(ppm.subarray(0, 11).toString().startsWith("P6\n2 1\n255\n"));
	const pgm = netpbm(new Uint8Array(2), 2, 1, 1);
	assert.ok(pgm.subarray(0, 11).toString().startsWith("P5\n2 1\n255\n"));
});
