/**
 * 打码（内容感知填充 / inpainting，LaMa ONNX）。笔画格式和 packages/shared/src/mask.ts 的 encodeMask 一致（这里只解码），改格式时两边一起改：
 * base64url 的 uint16 小端 [版本, 笔画数, 每笔：半径, 点数, x0, y0, …]，坐标和半径量化到 1/65535。
 * 坐标是 0–1 的比例，相对于用户旋转之前的整张图；半径是长边的比例。
 *
 * 被盖住的地方用 LaMa 模型补全（固定 512×512 输入、weight-only int8，模型在 Dockerfile 里烘焙，断网可用）：
 * 取笔画包围盒加边距得到区域，长边缩到不超过 REGION_MAX，切成最多 4 块 512 瓦片（重叠 feather 合并），
 * 逐块推理后放大回区域尺寸，按蒙版混合（原图在前，ICC 保留，见 lib.mjs 的 applyMask）。
 * 推理只在 ≤896² 的小图上跑，容器耗时和照片分辨率无关，最多 4 次。
 * 前端编辑界面用同一套几何（apps/web/src/viewer/inpaint.ts），改算法时两边一起改；
 * 涂抹过程中先用毛玻璃（frost.ts）占位，停笔后再算修复预览。
 */

const VERSION = 1;
const Q = 65535;
const MAX_POINTS = 2000;
const MAX_STROKES = 200;

/** 模型输入（瓦片）边长。 */
export const MASK_TILE = 512;
/** 瓦片步长。重叠 = MASK_TILE - STRIDE，用于 feather 合并。 */
const STRIDE = 384;
/** 缩放后区域的长边上限：MASK_TILE + STRIDE，保证每个方向最多 2 块瓦片、总共最多 4 块（成本上限）。 */
export const REGION_MAX = MASK_TILE + STRIDE;
/** 区域边距：包围盒长边的这个比例，至少这么多像素（蒙版栅格空间里）。给模型留出补全用的上下文。 */
const MARGIN_RATIO = 0.25;
const MARGIN_MIN = 8;
/** 找包围盒用的蒙版栅格长边。 */
const RASTER_EDGE = 1024;

/** 解码 x-mask；不合法时抛错（和 parseCrop 一样，坏参数直接让任务失败，不会悄悄生成没打码的预览）。 */
export function parseMask(value) {
	if (value === undefined || value === null || value === "") return null;
	const s = String(value);
	if (!/^[A-Za-z0-9_-]+$/.test(s)) throw new Error("bad mask");
	const bytes = Buffer.from(s, "base64url");
	if (bytes.length % 2 || bytes.length < 4) throw new Error("bad mask");
	const word = (i) => bytes.readUInt16LE(i * 2);
	const total = bytes.length / 2;
	if (word(0) !== VERSION) throw new Error("bad mask version");
	const count = word(1);
	if (!count || count > MAX_STROKES) throw new Error("bad mask");
	const strokes = [];
	let o = 2;
	let points = 0;
	for (let i = 0; i < count; i++) {
		if (o + 2 > total) throw new Error("bad mask");
		const r = word(o++) / Q;
		const n = word(o++);
		points += n;
		if (!n || r <= 0 || points > MAX_POINTS || o + n * 2 > total) throw new Error("bad mask");
		const p = [];
		for (let k = 0; k < n * 2; k++) p.push(word(o + k) / Q);
		strokes.push({ r, p });
		o += n * 2;
	}
	if (o !== total) throw new Error("bad mask");
	return strokes;
}

/** 画成 w×h 的蒙版（每像素 1 字节，盖住的是 255），按像素中心判断是否在笔画（圆头粗线）里。 */
export function rasterizeMask(strokes, w, h) {
	const out = new Uint8Array(w * h);
	const L = Math.max(w, h);
	const capsule = (ax, ay, bx, by, R) => {
		const x0 = Math.max(0, Math.floor(Math.min(ax, bx) - R));
		const x1 = Math.min(w - 1, Math.ceil(Math.max(ax, bx) + R));
		const y0 = Math.max(0, Math.floor(Math.min(ay, by) - R));
		const y1 = Math.min(h - 1, Math.ceil(Math.max(ay, by) + R));
		const dx = bx - ax;
		const dy = by - ay;
		const len2 = dx * dx + dy * dy;
		const R2 = R * R;
		for (let y = y0; y <= y1; y++) {
			const py = y + 0.5;
			for (let x = x0; x <= x1; x++) {
				const px = x + 0.5;
				const t = len2 ? Math.min(1, Math.max(0, ((px - ax) * dx + (py - ay) * dy) / len2)) : 0;
				const ex = px - ax - t * dx;
				const ey = py - ay - t * dy;
				if (ex * ex + ey * ey <= R2) out[y * w + x] = 255;
			}
		}
	};
	for (const s of strokes) {
		const R = Math.max(0.5, s.r * L);
		const p = s.p;
		if (p.length === 2) capsule(p[0] * w, p[1] * h, p[0] * w, p[1] * h, R);
		for (let i = 2; i < p.length; i += 2) capsule(p[i - 2] * w, p[i - 1] * h, p[i] * w, p[i + 1] * h, R);
	}
	return out;
}

/** 蒙版栅格的尺寸：长边 RASTER_EDGE（原图更小时不放大）。 */
export function maskRasterSize(w, h) {
	const s = Math.min(1, RASTER_EDGE / Math.max(w, h));
	return [Math.max(1, Math.round(w * s)), Math.max(1, Math.round(h * s))];
}

/** 蒙版里被盖住像素的包围盒（含端点），没有盖住任何像素时返回 null。 */
export function maskBBox(mask, w, h) {
	let x0 = w, y0 = h, x1 = -1, y1 = -1;
	for (let y = 0; y < h; y++) {
		for (let x = 0; x < w; x++) {
			if (!mask[y * w + x]) continue;
			if (x < x0) x0 = x;
			if (x > x1) x1 = x;
			if (y < y0) y0 = y;
			if (y > y1) y1 = y;
		}
	}
	return x1 < 0 ? null : { x: x0, y: y0, w: x1 - x0 + 1, h: y1 - y0 + 1 };
}

/** 包围盒加边距，收进图片范围。和包围盒同一个像素空间。 */
export function regionFor(bbox, w, h) {
	const margin = Math.max(MARGIN_MIN, Math.round(MARGIN_RATIO * Math.max(bbox.w, bbox.h)));
	const x = Math.max(0, bbox.x - margin);
	const y = Math.max(0, bbox.y - margin);
	return { x, y, w: Math.min(w, bbox.x + bbox.w + margin) - x, h: Math.min(h, bbox.y + bbox.h + margin) - y };
}

/** 区域缩放后的尺寸：长边不超过 REGION_MAX，不放大。 */
export function regionScale(rw, rh) {
	const s = Math.min(1, REGION_MAX / Math.max(rw, rh));
	return [Math.max(1, Math.round(rw * s)), Math.max(1, Math.round(rh * s))];
}

/**
 * 笔画换算成区域局部坐标（0–1，相对于区域），用来在缩放后的区域上栅格化蒙版。
 * region 和 W、H 同一个像素空间；半径是原图长边的比例，换算成区域长边的比例。
 */
export function localStrokes(strokes, region, W, H) {
	const k = Math.max(W, H) / Math.max(region.w, region.h);
	return strokes.map((s) => ({
		r: s.r * k,
		p: s.p.map((v, i) => (i % 2 ? (v * H - region.y) / region.h : (v * W - region.x) / region.w)),
	}));
}

/** 瓦片布局：tw×th 的区域（长边 ≤ REGION_MAX）切成 512 瓦片，每方向最多 2 块、总共最多 4 块。返回左上角坐标。 */
export function tilePlan(tw, th) {
	const axis = (d) => (d <= MASK_TILE ? [0] : [0, d - MASK_TILE]);
	const tiles = [];
	for (const y of axis(th)) for (const x of axis(tw)) tiles.push({ x, y });
	return tiles;
}

/** 一个方向上的 feather 权重：重叠区线性过渡，任意像素各瓦片权重之和为 1。d 是区域边长，o 是瓦片偏移。 */
function axisWeights(d, o) {
	const w = new Float32Array(d);
	if (d <= MASK_TILE) return w.fill(1);
	const o1 = d - MASK_TILE;
	const fade = MASK_TILE - o1;
	for (let i = 0; i < d; i++) {
		if (o === 0) w[i] = i <= o1 ? 1 : Math.max(0, (MASK_TILE - i) / fade);
		else w[i] = i >= MASK_TILE ? 1 : Math.max(0, (i - o1) / fade);
	}
	return w;
}

/**
 * 打包一块瓦片的模型输入：[1,4,512,512] float32，通道 0–2 是 RGB 0–1（蒙版盖住的地方置 0），通道 3 是二值蒙版。
 * 超出区域的像素取最近的边缘像素（edge clamp）。px 是 tw×th 的 8 位 RGB，mask 是同尺寸蒙版（255 = 盖住）。
 */
export function packTile(px, tw, th, mask, tile) {
	const T = MASK_TILE;
	const plane = T * T;
	const out = new Float32Array(4 * plane);
	for (let y = 0; y < T; y++) {
		const sy = Math.min(th - 1, tile.y + y);
		for (let x = 0; x < T; x++) {
			const sx = Math.min(tw - 1, tile.x + x);
			const o = sy * tw + sx;
			const i = y * T + x;
			const m = mask[o] ? 1 : 0;
			out[3 * plane + i] = m;
			if (!m) for (let c = 0; c < 3; c++) out[c * plane + i] = px[o * 3 + c] / 255;
		}
	}
	return out;
}

/** 把一块瓦片的输出（[1,3,512,512] float32，0–1）按 feather 权重累加进区域填充缓冲。fill 是 tw*th*3，wsum 是 tw*th。 */
export function accumulateTile(fill, wsum, data, tw, th, tile) {
	const T = MASK_TILE;
	const plane = T * T;
	const wx = axisWeights(tw, tile.x);
	const wy = axisWeights(th, tile.y);
	for (let y = 0; y < T; y++) {
		const ry = tile.y + y;
		if (ry >= th) continue;
		for (let x = 0; x < T; x++) {
			const rx = tile.x + x;
			if (rx >= tw) continue;
			const w = wx[rx] * wy[ry];
			if (!w) continue;
			const i = ry * tw + rx;
			const j = y * T + x;
			for (let c = 0; c < 3; c++) fill[i * 3 + c] += data[c * plane + j] * 255 * w;
			wsum[i] += w;
		}
	}
}

/** 填充缓冲 → 8 位 RGB。wsum 为 0 的像素不该出现（瓦片一定覆盖整个区域），兜底当 1。 */
export function fillPixels(fill, wsum) {
	const out = new Uint8Array(wsum.length * 3);
	for (let i = 0; i < wsum.length; i++) {
		const w = wsum[i] || 1;
		for (let c = 0; c < 3; c++) out[i * 3 + c] = Math.max(0, Math.min(255, Math.round(fill[i * 3 + c] / w)));
	}
	return out;
}

/** PPM（P6，RGB）或 PGM（P5，灰度）文件，vips 可以直接读。 */
export function netpbm(px, w, h, ch) {
	const head = Buffer.from(`${ch === 3 ? "P6" : "P5"}\n${w} ${h}\n255\n`);
	return Buffer.concat([head, Buffer.from(px.buffer, px.byteOffset, px.byteLength)]);
}
