/** 水平碎片检测的算法版本。修改采样或评分规则时递增，浏览器缓存随之失效。 */
export const SEAM_MODEL = 1;
export const SEAM_SCAN_BATCH = 2000;
export const SEAM_MIN_SCORE = 0.62;

const SAMPLES = 128;
const BAND = 8;
const SOURCE_BAND = 24;
const COARSE_BINS = 16;
const COARSE_PER_EDGE = 6;
const MAX_PAIRS = 100;

export interface RgbPixels {
	data: Uint8Array | Uint8ClampedArray;
	width: number;
	height: number;
}

/** 左右边缘都按图像原本的从左到右顺序保存；每个像素是 RGB，纵向固定采样成 128 点。 */
export type EdgeStrip = Uint8Array;

export interface SeamFeature {
	id: string;
	rev: number;
	width: number;
	height: number;
	left: EdgeStrip;
	right: EdgeStrip;
	leftCoarse: Float32Array;
	rightCoarse: Float32Array;
}

export interface SeamPair {
	leftId: string;
	rightId: string;
	score: number;
}

export interface SeamMetrics {
	score: number;
	continuity: number;
	colour: number;
	structure: number;
	texture: number;
}

const clamp = (v: number) => Math.max(0, Math.min(1, v));

/**
 * 用区域平均把一条边缘缩到固定的 128×8 RGB 条带。输入是浏览器缩略图的 RGBA 像素，
 * 不依赖 Canvas，因此同一套算法也能在 Node 测试里直接跑合成图片。
 */
function sampleEdge({ data, width, height }: RgbPixels, side: "left" | "right"): EdgeStrip {
	const sourceWidth = Math.max(1, Math.min(SOURCE_BAND, width));
	const startX = side === "left" ? 0 : width - sourceWidth;
	const out = new Uint8Array(SAMPLES * BAND * 3);
	for (let y = 0; y < SAMPLES; y++) {
		const y0 = Math.floor((y * height) / SAMPLES);
		const y1 = Math.max(y0 + 1, Math.floor(((y + 1) * height) / SAMPLES));
		for (let x = 0; x < BAND; x++) {
			const x0 = startX + Math.floor((x * sourceWidth) / BAND);
			const x1 = startX + Math.max(Math.floor((x * sourceWidth) / BAND) + 1, Math.floor(((x + 1) * sourceWidth) / BAND));
			let r = 0;
			let g = 0;
			let b = 0;
			let n = 0;
			for (let sy = y0; sy < Math.min(y1, height); sy++) {
				for (let sx = x0; sx < Math.min(x1, width); sx++) {
					const p = (sy * width + sx) * 4;
					r += data[p]!;
					g += data[p + 1]!;
					b += data[p + 2]!;
					n++;
				}
			}
			const p = (y * BAND + x) * 3;
			out[p] = Math.round(r / n);
			out[p + 1] = Math.round(g / n);
			out[p + 2] = Math.round(b / n);
		}
	}
	return out;
}

/** 粗筛签名：靠近接缝的四列，缩成 16 个纵向颜色格。 */
function coarse(strip: EdgeStrip, side: "left" | "right"): Float32Array {
	const out = new Float32Array(COARSE_BINS * 3);
	for (let bin = 0; bin < COARSE_BINS; bin++) {
		const y0 = Math.floor((bin * SAMPLES) / COARSE_BINS);
		const y1 = Math.floor(((bin + 1) * SAMPLES) / COARSE_BINS);
		let r = 0;
		let g = 0;
		let b = 0;
		let n = 0;
		for (let y = y0; y < y1; y++) {
			for (let k = 0; k < 4; k++) {
				const x = side === "left" ? k : BAND - 1 - k;
				const p = (y * BAND + x) * 3;
				r += strip[p]!;
				g += strip[p + 1]!;
				b += strip[p + 2]!;
				n++;
			}
		}
		out[bin * 3] = r / n / 255;
		out[bin * 3 + 1] = g / n / 255;
		out[bin * 3 + 2] = b / n / 255;
	}
	return out;
}

export function extractSeamFeature(id: string, rev: number, pixels: RgbPixels): SeamFeature {
	if (!pixels.width || !pixels.height || pixels.data.length < pixels.width * pixels.height * 4) throw new Error("invalid image pixels");
	const left = sampleEdge(pixels, "left");
	const right = sampleEdge(pixels, "right");
	return {
		id,
		rev,
		width: pixels.width,
		height: pixels.height,
		left,
		right,
		leftCoarse: coarse(left, "left"),
		rightCoarse: coarse(right, "right"),
	};
}

function coarseDistance(a: Float32Array, b: Float32Array): number {
	let d = 0;
	for (let i = 0; i < a.length; i++) d += Math.abs(a[i]! - b[i]!);
	return d / a.length;
}

/**
 * 接缝评分：预测下一段像素是否自然、接缝颜色是否平滑，以及两侧沿边缘的明暗变化是否一致。
 * 最后一项很重要：纯色天空、墙面即使颜色接近，也没有足够纹理证明它们原来相连，因此纹理权重很低。
 */
export function scoreSeam(a: EdgeStrip, b: EdgeStrip): SeamMetrics {
	let prediction = 0;
	let jump = 0;
	let internal = 0;
	let n = 0;
	const ag = new Float64Array(SAMPLES);
	const bg = new Float64Array(SAMPLES);
	for (let y = 0; y < SAMPLES; y++) {
		for (let c = 0; c < 3; c++) {
			const a0 = a[(y * BAND + BAND - 1) * 3 + c]!;
			const a1 = a[(y * BAND + BAND - 2) * 3 + c]!;
			const a2 = a[(y * BAND + BAND - 3) * 3 + c]!;
			const b0 = b[(y * BAND) * 3 + c]!;
			const b1 = b[(y * BAND + 1) * 3 + c]!;
			const b2 = b[(y * BAND + 2) * 3 + c]!;
			prediction += Math.abs(2 * a0 - a1 - b0) + Math.abs(2 * b0 - b1 - a0);
			jump += Math.abs(a0 - b0);
			internal += Math.abs(a0 - 2 * a1 + a2) + Math.abs(b0 - 2 * b1 + b2);
			n++;
		}
		const ap = (y * BAND + BAND - 1) * 3;
		const bp = y * BAND * 3;
		ag[y] = 0.299 * a[ap]! + 0.587 * a[ap + 1]! + 0.114 * a[ap + 2]!;
		bg[y] = 0.299 * b[bp]! + 0.587 * b[bp + 1]! + 0.114 * b[bp + 2]!;
	}
	prediction /= n * 2 * 255;
	jump /= n * 255;
	internal /= n * 2 * 255;
	const continuity = clamp(1 - prediction / (0.055 + internal * 0.7));
	const colour = clamp(1 - jump / 0.2);

	let dot = 0;
	let aa = 0;
	let bb = 0;
	for (let y = 0; y < SAMPLES - 1; y++) {
		const da = ag[y + 1]! - ag[y]!;
		const db = bg[y + 1]! - bg[y]!;
		dot += da * db;
		aa += da * da;
		bb += db * db;
	}
	const structure = aa > 0 && bb > 0 ? clamp(dot / Math.sqrt(aa * bb)) : 0;
	const texture = clamp((Math.sqrt(aa / (SAMPLES - 1)) + Math.sqrt(bb / (SAMPLES - 1))) / 2 / 6);
	// 只有几乎完全没有纵向纹理时才降权；自然照片较平滑的部分不应该被过度惩罚。
	const evidence = clamp(texture / 0.04);
	const score = (continuity * 0.5 + colour * 0.15 + structure * 0.35) * evidence;
	return { score, continuity, colour, structure, texture };
}

/**
 * 每张图只保留粗筛最接近的 6 个右侧候选，再算完整接缝分数。2,000 张时不需要两两做精细比较，
 * 也不引入向量索引或额外依赖。高度差超过 4% 的直接跳过（同一次切分的两半通常完全一致）。
 */
export function findHorizontalPairs(features: SeamFeature[], minScore = SEAM_MIN_SCORE): SeamPair[] {
	const pairs: SeamPair[] = [];
	for (const left of features) {
		const near: { feature: SeamFeature; distance: number }[] = [];
		for (const right of features) {
			if (left.id === right.id) continue;
			const ratio = Math.min(left.height, right.height) / Math.max(left.height, right.height);
			if (ratio < 0.96) continue;
			near.push({ feature: right, distance: coarseDistance(left.rightCoarse, right.leftCoarse) });
		}
		near.sort((a, b) => a.distance - b.distance);
		for (const { feature: right } of near.slice(0, COARSE_PER_EDGE)) {
			const score = scoreSeam(left.right, right.left).score;
			if (score >= minScore) pairs.push({ leftId: left.id, rightId: right.id, score });
		}
	}
	return pairs.sort((a, b) => b.score - a.score || a.leftId.localeCompare(b.leftId) || a.rightId.localeCompare(b.rightId)).slice(0, MAX_PAIRS);
}
