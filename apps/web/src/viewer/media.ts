import { type CropBox, cropOf, croppedSize, rotateBox } from "@nana/shared";
import type { AssetDetail } from "./types";

const fileUrl = (id: string, role: string, rev?: number) => `/api/a/${id}/${role}${rev !== undefined ? `?v=${rev}` : ""}`;

/**
 * 视频播放候选地址：只播原件（见 apps/worker/src/process.ts）。
 * 原件通常是 HEVC；超长 / 超大转不动的非 HEVC 视频保留原件（多为 H.264），浏览器能解就播。
 * 解不了（比如 Firefox 播 HEVC）由 <video> 的 onError 落到“不支持”。Live Photo 的动态部分（live_video）同理。
 */
export function videoSources(a: AssetDetail): string[] {
	const role = a.kind === "live" ? "live_video" : "original";
	const original = a.files.find((f) => f.role === role);
	const playable = original && /^video\/(mp4|quicktime)$/.test(original.mime);
	return playable ? [fileUrl(a.id, role)] : [];
}

export const downloadUrl = (id: string, role: string) => `/api/a/${id}/${role}?download=1`;

export type FaceBox = CropBox;

/**
 * 人脸框（0–1，按用户旋转之前的照片）换算到顺时针转过 rotation 度的预览上。
 * 和 vips rot / CSS rotate 的方向一致。
 */
export const rotateFaceBox = (b: FaceBox, rotation: number): FaceBox => rotateBox(b, rotation);

/** 旋转之后的框（0–1）换算到裁切后的预览上；中心落在裁切框外面的返回 null（不显示）。 */
export function cropFaceBox(b: FaceBox, crop: CropBox | null): FaceBox | null {
	if (!crop) return b;
	const r = { x: (b.x - crop.x) / crop.w, y: (b.y - crop.y) / crop.h, w: b.w / crop.w, h: b.h / crop.h };
	const cx = r.x + r.w / 2;
	const cy = r.y + r.h / 2;
	return cx < 0 || cx > 1 || cy < 0 || cy > 1 ? null : r;
}

/** 条目的裁切框（没有裁切时为 null）。 */
export const assetCrop = (a: AssetDetail): CropBox | null => cropOf(a);

/** 显示尺寸：旋转、裁切之后（列表接口返回的也是这个尺寸）。尺寸未知时为 null。 */
export function displayDims(a: AssetDetail): [number, number] | null {
	if (!a.width || !a.height) return null;
	return croppedSize(a.width, a.height, cropOf(a));
}

/**
 * 编辑界面的底图：旋转之后、裁切之前、没有打码的整张图。都没有时就是预览；裁切或打码过的照片用处理时另存的底图（role = base）。
 * rotation 是这张图本身已经转过的角度。
 */
export function editSource(a: AssetDetail): { url: string; rotation: number; crop: CropBox | null; mask: string | null } {
	const crop = cropOf(a);
	const mask = a.mask ?? null;
	// 裁切或打码过的预览不是整张图：用处理时另存的底图（未裁切、未打码）
	const url = crop || mask ? fileUrl(a.id, "base", a.derived_rev) : fileUrl(a.id, "preview", a.derived_rev);
	return { url, rotation: a.rotation, crop, mask };
}
