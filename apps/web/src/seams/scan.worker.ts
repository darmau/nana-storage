import { extractSeamFeature, findHorizontalPairs, type SeamFeature } from "./detector";
import { loadCachedFeatures, loadIgnoredPairs, saveCachedFeatures, seamPairKey } from "./cache";
import type { SeamScanAsset, SeamScanMessage, SeamScanRequest } from "./types";

const CONCURRENCY = 3;
const SAVE_BATCH = 20;

const send = (message: SeamScanMessage) => postMessage(message);

/** 解码一张同源缩略图并立即释放位图。Worker 内只保留几 KB 的边缘特征。 */
async function decode(asset: SeamScanAsset): Promise<SeamFeature> {
	const response = await fetch(asset.url, { credentials: "same-origin" });
	if (!response.ok) throw new Error(`HTTP ${response.status}`);
	const blob = await response.blob();
	const bitmap = await createImageBitmap(blob);
	try {
		const canvas = new OffscreenCanvas(bitmap.width, bitmap.height);
		const context = canvas.getContext("2d", { willReadFrequently: true });
		if (!context) throw new Error("Canvas 2D unavailable");
		context.drawImage(bitmap, 0, 0);
		const image = context.getImageData(0, 0, bitmap.width, bitmap.height);
		const feature = extractSeamFeature(asset.id, asset.rev, {
			data: image.data,
			width: image.width,
			height: image.height,
		});
		canvas.width = 1;
		canvas.height = 1;
		return feature;
	} finally {
		bitmap.close();
	}
}

self.onmessage = async (e: MessageEvent<SeamScanRequest>) => {
	try {
		const { assets } = e.data;
		const cached = await loadCachedFeatures(assets);
		const features = new Map<string, SeamFeature>(cached);
		const missing = assets.filter((a) => !cached.has(a.id));
		let cursor = 0;
		let done = cached.size;
		let failed = 0;
		let pending: SeamFeature[] = [];
		const progress = () => send({ type: "progress", done, total: assets.length, cached: cached.size, failed });
		progress();

		const flush = async () => {
			const batch = pending;
			pending = [];
			await saveCachedFeatures(batch);
		};
		const work = async () => {
			for (;;) {
				const asset = missing[cursor++];
				if (!asset) return;
				try {
					const feature = await decode(asset);
					features.set(asset.id, feature);
					pending.push(feature);
					if (pending.length >= SAVE_BATCH) await flush();
				} catch {
					failed++;
				}
				done++;
				progress();
			}
		};
		await Promise.all(Array.from({ length: Math.min(CONCURRENCY, missing.length) }, work));
		await flush();

		const ignored = await loadIgnoredPairs();
		const pairs = findHorizontalPairs(assets.flatMap((a) => {
			const feature = features.get(a.id);
			return feature ? [feature] : [];
		})).filter((p) => !ignored.has(seamPairKey(p.leftId, p.rightId)));
		send({ type: "done", pairs, total: assets.length, cached: cached.size, failed });
	} catch (error) {
		send({ type: "error", error: String(error) });
	}
};
