import { type MaskStroke, rotatePoint } from "@nana/shared";

/**
 * 编辑界面的打码修复预览（LaMa inpainting）：和 apps/processor/mask.mjs 是同一套几何
 * （常数、函数语义完全一致），改算法时两边一起改。inpaint.test.ts 直接对比容器版。
 * 浏览器没有 Buffer，像素一律用 Uint8Array / Float32Array。
 *
 * 和容器版的差别只在编排：容器在未旋转的预览上算、浏览器在旋转后的底图上算（笔画先 rotatePoint 转过去），
 * 90° 旋转下几何等价，模型数值有微小差异（和 CLIP 跨架构差异同量级，可接受）。
 * 涂抹过程中先用毛玻璃（frost.ts）占位，停笔后再算这里的修复预览。
 */

/** 模型输入（瓦片）边长。 */
export const MASK_TILE = 512;
/** 瓦片步长。重叠 = MASK_TILE - STRIDE，用于 feather 合并。 */
const STRIDE = 384;
/** 缩放后区域的长边上限：MASK_TILE + STRIDE，保证每个方向最多 2 块瓦片、总共最多 4 块（成本上限）。 */
export const REGION_MAX = MASK_TILE + STRIDE;
/** 区域边距：包围盒长边的这个比例，至少这么多像素（蒙版栅格空间里）。给模型留出补全用的上下文。 */
const MARGIN_RATIO = 0.25;
const MARGIN_MIN = 8;
/** 找包围盒用的蒙版栅格长边（也是工作 canvas 的长边，和 frost.ts 的 FROST_EDGE 一致）。 */
const RASTER_EDGE = 1024;

export interface Box {
	x: number;
	y: number;
	w: number;
	h: number;
}

/** 画成 w×h 的蒙版（每像素 1 字节，盖住的是 255），按像素中心判断是否在笔画（圆头粗线胶囊）里。 */
export function rasterizeMask(strokes: MaskStroke[], w: number, h: number): Uint8Array {
	const out = new Uint8Array(w * h);
	const L = Math.max(w, h);
	const capsule = (ax: number, ay: number, bx: number, by: number, R: number) => {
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
		if (p.length === 2) capsule(p[0]! * w, p[1]! * h, p[0]! * w, p[1]! * h, R);
		for (let i = 2; i < p.length; i += 2) capsule(p[i - 2]! * w, p[i - 1]! * h, p[i]! * w, p[i + 1]! * h, R);
	}
	return out;
}

/** 蒙版栅格的尺寸：长边 RASTER_EDGE（原图更小时不放大）。 */
export function maskRasterSize(w: number, h: number): [number, number] {
	const s = Math.min(1, RASTER_EDGE / Math.max(w, h));
	return [Math.max(1, Math.round(w * s)), Math.max(1, Math.round(h * s))];
}

/** 蒙版里被盖住像素的包围盒（含端点），没有盖住任何像素时返回 null。 */
export function maskBBox(mask: Uint8Array, w: number, h: number): Box | null {
	let x0 = w,
		y0 = h,
		x1 = -1,
		y1 = -1;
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
export function regionFor(bbox: Box, w: number, h: number): Box {
	const margin = Math.max(MARGIN_MIN, Math.round(MARGIN_RATIO * Math.max(bbox.w, bbox.h)));
	const x = Math.max(0, bbox.x - margin);
	const y = Math.max(0, bbox.y - margin);
	return { x, y, w: Math.min(w, bbox.x + bbox.w + margin) - x, h: Math.min(h, bbox.y + bbox.h + margin) - y };
}

/** 区域缩放后的尺寸：长边不超过 REGION_MAX，不放大。 */
export function regionScale(rw: number, rh: number): [number, number] {
	const s = Math.min(1, REGION_MAX / Math.max(rw, rh));
	return [Math.max(1, Math.round(rw * s)), Math.max(1, Math.round(rh * s))];
}

/**
 * 笔画换算成区域局部坐标（0–1，相对于区域），用来在缩放后的区域上栅格化蒙版。
 * region 和 W、H 同一个像素空间；半径是原图长边的比例，换算成区域长边的比例。
 */
export function localStrokes(strokes: MaskStroke[], region: Box, W: number, H: number): MaskStroke[] {
	const k = Math.max(W, H) / Math.max(region.w, region.h);
	return strokes.map((s) => ({
		r: s.r * k,
		p: s.p.map((v, i) => (i % 2 ? (v * H - region.y) / region.h : (v * W - region.x) / region.w)),
	}));
}

/** 瓦片布局：tw×th 的区域（长边 ≤ REGION_MAX）切成 512 瓦片，每方向最多 2 块、总共最多 4 块。返回左上角坐标。 */
export function tilePlan(tw: number, th: number): { x: number; y: number }[] {
	const axis = (d: number) => (d <= MASK_TILE ? [0] : [0, d - MASK_TILE]);
	const tiles: { x: number; y: number }[] = [];
	for (const y of axis(th)) for (const x of axis(tw)) tiles.push({ x, y });
	return tiles;
}

/** 一个方向上的 feather 权重：重叠区线性过渡，任意像素各瓦片权重之和为 1。d 是区域边长，o 是瓦片偏移。 */
function axisWeights(d: number, o: number): Float32Array {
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
export function packTile(px: Uint8Array, tw: number, th: number, mask: Uint8Array, tile: { x: number; y: number }): Float32Array {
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
			if (!m) for (let c = 0; c < 3; c++) out[c * plane + i] = px[o * 3 + c]! / 255;
		}
	}
	return out;
}

/** 把一块瓦片的输出（[1,3,512,512] float32，0–1）按 feather 权重累加进区域填充缓冲。fill 是 tw*th*3，wsum 是 tw*th。 */
export function accumulateTile(fill: Float32Array, wsum: Float32Array, data: Float32Array, tw: number, th: number, tile: { x: number; y: number }) {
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
			const w = wx[rx]! * wy[ry]!;
			if (!w) continue;
			const i = ry * tw + rx;
			const j = y * T + x;
			for (let c = 0; c < 3; c++) fill[i * 3 + c] = fill[i * 3 + c]! + data[c * plane + j]! * 255 * w;
			wsum[i] = wsum[i]! + w;
		}
	}
}

/** 填充缓冲 → 8 位 RGB。wsum 为 0 的像素不该出现（瓦片一定覆盖整个区域），兜底当 1。 */
export function fillPixels(fill: Float32Array, wsum: Float32Array): Uint8Array {
	const out = new Uint8Array(wsum.length * 3);
	for (let i = 0; i < wsum.length; i++) {
		const w = wsum[i] || 1;
		for (let c = 0; c < 3; c++) out[i * 3 + c] = Math.max(0, Math.min(255, Math.round(fill[i * 3 + c]! / w)));
	}
	return out;
}

function canvas(w: number, h: number) {
	const c = document.createElement("canvas");
	c.width = w;
	c.height = h;
	return c;
}

/**
 * 底图（已经加载好的 img，底图方向）的修复版本：和 frostImage 一样先在长边 ≤1024 的工作 canvas 上算（不放大），
 * 笔画先转到底图方向，只在包围盒加边距的区域上逐瓦片调 runTile（lama.ts 的模型会话），
 * 填充画回区域位置，返回整张工作 canvas（区域被修复，其余是原像素）。
 * 调用方像毛玻璃一样用 drawMaskOverlay 按笔画把它露出来。
 */
export async function inpaintImage(
	img: HTMLImageElement,
	strokes: MaskStroke[],
	rotation: number,
	runTile: (input: Float32Array) => Promise<Float32Array>,
): Promise<HTMLCanvasElement> {
	const [W, H] = maskRasterSize(img.naturalWidth, img.naturalHeight);
	const work = canvas(W, H);
	const wctx = work.getContext("2d")!;
	wctx.drawImage(img, 0, 0, W, H);
	// 输出是工作 canvas 的副本：区域外保持原像素
	const out = canvas(W, H);
	const octx = out.getContext("2d")!;
	octx.drawImage(work, 0, 0);
	// 笔画是相对于旋转之前的整张图，先换算到底图方向（半径是长边的比例，旋转不改变长边）
	const turned: MaskStroke[] = strokes.map((s) => {
		const p: number[] = [];
		for (let i = 0; i < s.p.length; i += 2) {
			const [x, y] = rotatePoint(s.p[i]!, s.p[i + 1]!, rotation);
			p.push(x, y);
		}
		return { r: s.r, p };
	});
	const bbox = maskBBox(rasterizeMask(turned, W, H), W, H);
	// 笔画没盖住任何像素中心（极小的点）：和没打码一样
	if (!bbox) return out;
	const region = regionFor(bbox, W, H);
	const [tw, th] = regionScale(region.w, region.h);
	// 裁出区域，缩放到模型尺寸（不放大）
	const small = canvas(tw, th);
	const sctx = small.getContext("2d", { willReadFrequently: true })!;
	sctx.imageSmoothingQuality = "high";
	sctx.drawImage(work, region.x, region.y, region.w, region.h, 0, 0, tw, th);
	const rgba = sctx.getImageData(0, 0, tw, th).data;
	const px = new Uint8Array(tw * th * 3);
	for (let i = 0; i < tw * th; i++) for (let c = 0; c < 3; c++) px[i * 3 + c] = rgba[i * 4 + c]!;
	const mask = rasterizeMask(localStrokes(turned, region, W, H), tw, th);
	const fill = new Float32Array(tw * th * 3);
	const wsum = new Float32Array(tw * th);
	for (const tile of tilePlan(tw, th)) {
		const output = await runTile(packTile(px, tw, th, mask, tile));
		accumulateTile(fill, wsum, output, tw, th, tile);
	}
	const rgb = fillPixels(fill, wsum);
	const filled = sctx.createImageData(tw, th);
	for (let i = 0; i < tw * th; i++) {
		for (let c = 0; c < 3; c++) filled.data[i * 4 + c] = rgb[i * 3 + c]!;
		filled.data[i * 4 + 3] = 255;
	}
	sctx.putImageData(filled, 0, 0);
	// 放大回区域尺寸，画回副本的区域位置
	octx.imageSmoothingQuality = "high";
	octx.drawImage(small, 0, 0, tw, th, region.x, region.y, region.w, region.h);
	return out;
}