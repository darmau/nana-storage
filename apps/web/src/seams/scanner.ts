import { api } from "../api";
import { SEAM_SCAN_MAX } from "./detector";
import type { Page } from "../library/queries";
import { KIND_VIDEO, thumbUrl, type TimelineItem } from "../timeline/types";
import type { SeamScanAsset, SeamScanMessage } from "./types";

export interface FolderScanAssets {
	assets: SeamScanAsset[];
	items: Map<string, TimelineItem>;
	truncated: boolean;
}

/** 只列当前文件夹，不包含子文件夹；沿用现有 500 条分页和登录、错误处理。 */
export async function folderScanAssets(folderId: string): Promise<FolderScanAssets> {
	const assets: SeamScanAsset[] = [];
	const items = new Map<string, TimelineItem>();
	let offset = 0;
	let truncated = false;
	for (;;) {
		const page = await api<Page>(`/folders/${folderId}/assets?offset=${offset}`);
		for (const item of page.items) {
			if (item[3] === KIND_VIDEO) continue;
			if (assets.length >= SEAM_SCAN_MAX) {
				truncated = true;
				break;
			}
			assets.push({ id: item[0], rev: item[7], url: thumbUrl(item[0], item[7]) });
			items.set(item[0], item);
		}
		if (truncated || page.next === null) break;
		offset = page.next;
	}
	return { assets, items, truncated };
}

/** 启动一个独立 Worker。返回的函数会立即终止扫描并释放已经解码的图片。 */
export function scanHorizontalSeams(assets: SeamScanAsset[], onMessage: (message: SeamScanMessage) => void): () => void {
	const worker = new Worker(new URL("./scan.worker.ts", import.meta.url), { type: "module" });
	worker.onmessage = (e: MessageEvent<SeamScanMessage>) => onMessage(e.data);
	worker.onerror = (e) => onMessage({ type: "error", error: e.message || "worker failed" });
	worker.postMessage({ assets });
	return () => worker.terminate();
}
