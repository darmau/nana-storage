import { api } from "../api";
import { SEAM_SCAN_BATCH } from "./detector";
import type { Page } from "../library/queries";
import { KIND_VIDEO, thumbUrl, type TimelineItem } from "../timeline/types";
import type { SeamScanAsset, SeamScanMessage } from "./types";

export interface FolderScanAssets {
	assets: SeamScanAsset[];
	items: Map<string, TimelineItem>;
	/** 下一批在接口默认排序中的偏移；null 表示当前文件夹已经读完。 */
	next: number | null;
}

/**
 * 只列当前文件夹，不包含子文件夹；沿用现有 500 条分页和登录、错误处理。
 * 每批最多取 limit 张非视频照片。在一页中间达到上限时，从当前条目准确的偏移继续，避免漏图或重复。
 */
export async function folderScanAssets(folderId: string, offset = 0, limit = SEAM_SCAN_BATCH): Promise<FolderScanAssets> {
	const assets: SeamScanAsset[] = [];
	const items = new Map<string, TimelineItem>();
	let next: number | null = null;
	outer: for (;;) {
		const page = await api<Page>(`/folders/${folderId}/assets?offset=${offset}`);
		for (let index = 0; index < page.items.length; index++) {
			const item = page.items[index]!;
			if (item[3] === KIND_VIDEO) continue;
			if (assets.length >= limit) {
				next = offset + index;
				break outer;
			}
			assets.push({ id: item[0], rev: item[7], url: thumbUrl(item[0], item[7]) });
			items.set(item[0], item);
		}
		if (page.next === null) break;
		offset = page.next;
	}
	return { assets, items, next };
}

/** 追加下一批但保留前面的特征来源；每次扫描累计列表，跨批次边界的碎片也能配对。 */
export function mergeFolderScanAssets(current: FolderScanAssets, batch: FolderScanAssets): FolderScanAssets {
	return {
		assets: [...current.assets, ...batch.assets],
		items: new Map([...current.items, ...batch.items]),
		next: batch.next,
	};
}

/** 启动一个独立 Worker。返回的函数会立即终止扫描并释放已经解码的图片。 */
export function scanHorizontalSeams(assets: SeamScanAsset[], onMessage: (message: SeamScanMessage) => void): () => void {
	const worker = new Worker(new URL("./scan.worker.ts", import.meta.url), { type: "module" });
	worker.onmessage = (e: MessageEvent<SeamScanMessage>) => onMessage(e.data);
	worker.onerror = (e) => onMessage({ type: "error", error: e.message || "worker failed" });
	worker.postMessage({ assets });
	return () => worker.terminate();
}
