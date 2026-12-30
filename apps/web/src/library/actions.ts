import type { QueryClient } from "@tanstack/react-query";
import { COMPRESS_BATCH_MAX, type ComposeDirection } from "@nana/shared";
import { t } from "../i18n";
import { api } from "../api";
import { collapseStack } from "../timeline/expand";
import { armLibrarySync } from "./sync";
import { watchCompose, watchLivePhoto } from "./processing";

export type BatchAction =
	| { action: "favorite"; value: boolean }
	| { action: "archive"; value: boolean }
	| { action: "trash" }
	| { action: "restore" }
	| { action: "delete-forever" }
	| { action: "move"; folderId: string | null }
	| { action: "set-time"; takenAt: { local: string; tzOffsetMin: number } }
	| { action: "shift-time"; deltaMin: number; fallbackTzOffsetMin: number }
	| { action: "set-location"; location: { lat: number; lon: number } | null };

/** 资料库里任何数据变了以后，刷新所有相关列表。 */
export function invalidateLibrary(qc: QueryClient) {
	for (const key of ["gallery", "timeline", "list", "search", "asset", "folders", "albums", "smart-sets", "duplicates", "compress", "people", "storage-summary", "stats", "stack", "trash"])
		void qc.invalidateQueries({ queryKey: [key] });
}

/** “不折叠这组”：整组不再参与相似照片分组，收起并刷新。 */
export async function dismissStack(qc: QueryClient, stackId: string) {
	await api(`/stacks/${stackId}/dismiss`, { method: "POST", json: {} });
	collapseStack(stackId);
	void qc.invalidateQueries({ queryKey: ["stack"] });
	invalidateLibrary(qc);
}

export async function batch(qc: QueryClient, ids: string[], action: BatchAction) {
	const res = await api<{ changed: number; skipped?: number }>("/assets/batch", { method: "POST", json: { ids, ...action } });
	invalidateLibrary(qc);
	if (res.skipped) throw new Error(t.actions.restorePartial(res.changed, res.skipped));
	return res;
}

/** 清空回收站：非阻塞，服务端记下 cutoff 后投递队列逐批删除，列表靠 sync 自动更新。返回还剩多少张待删。 */
export async function emptyTrash(qc: QueryClient) {
	const res = await api<{ active: boolean; remaining: number }>("/trash/empty", { method: "POST" });
	invalidateLibrary(qc);
	armLibrarySync();
	return res;
}

/** 原图压缩：给选中的照片建任务（每次最多 COMPRESS_BATCH_MAX 张，按批发；maxEdge 是长边上限，0 不缩小）。 */
export async function compressOriginals(qc: QueryClient, ids: string[], maxEdge = 0) {
	let queued = 0;
	let skipped = 0;
	for (let i = 0; i < ids.length; i += COMPRESS_BATCH_MAX) {
		const r = await api<{ queued: number; skipped: number }>("/compress", { method: "POST", json: { ids: ids.slice(i, i + COMPRESS_BATCH_MAX), maxEdge } });
		queued += r.queued;
		skipped += r.skipped;
	}
	// 页头的数字和三个列表（列表的 key 是 ["list", "compress", …]，见 listQuery）
	void qc.invalidateQueries({ queryKey: ["compress"] });
	void qc.invalidateQueries({ queryKey: ["list", "compress"] });
	void qc.invalidateQueries({ queryKey: ["jobs"] });
	return { queued, skipped };
}

/**
 * 拼接 / 切割：服务端新建条目和任务，处理好之前新照片看不到；全部处理好之后原照片移进回收站。
 * 开始同步检查（sync.ts），处理好时列表自己更新。
 */
export async function stitchPhotos(qc: QueryClient, ids: string[], direction: ComposeDirection) {
	const res = await api<{ assetIds: string[] }>("/compose/stitch", { method: "POST", json: { ids, direction } });
	afterCompose(qc, ids, res.assetIds);
	return res;
}

export async function splitPhoto(qc: QueryClient, id: string, direction: ComposeDirection, cuts: number[]) {
	const res = await api<{ assetIds: string[] }>("/compose/split", { method: "POST", json: { id, direction, cuts } });
	afterCompose(qc, [id], res.assetIds);
	return res;
}

function afterCompose(qc: QueryClient, sourceIds: string[], newIds: string[]) {
	invalidateLibrary(qc);
	void qc.invalidateQueries({ queryKey: ["jobs"] });
	armLibrarySync();
	// 原照片叠遮罩，直到新照片处理好（之后原照片移进回收站）
	watchCompose(sourceIds, newIds, () => invalidateLibrary(qc));
}

/** 短视频转 Live Photo：同一个条目从视频变成 Live Photo，转换完成前盖遮罩，完成后列表自己更新。 */
export async function convertToLivePhoto(qc: QueryClient, id: string, atMs: number) {
	const res = await api<{ ok: true }>("/live-photo", { method: "POST", json: { id, atMs } });
	invalidateLibrary(qc);
	void qc.invalidateQueries({ queryKey: ["jobs"] });
	armLibrarySync();
	watchLivePhoto(id, () => invalidateLibrary(qc));
	return res;
}

export async function addToAlbum(qc: QueryClient, albumId: string, ids: string[]) {
	const res = await api<{ added: number }>(`/albums/${albumId}/assets`, { method: "POST", json: { assetIds: ids } });
	invalidateLibrary(qc);
	return res;
}

export async function removeFromAlbum(qc: QueryClient, albumId: string, ids: string[]) {
	const res = await api<{ removed: number }>(`/albums/${albumId}/remove`, { method: "POST", json: { assetIds: ids } });
	invalidateLibrary(qc);
	return res;
}

interface DownloadResult {
	url: string;
	files: number;
	bytes: number;
	skipped: number;
}

/** 让浏览器自己的下载管理器接收 zip（不经过页面内存）。 */
async function startDownload(json: { ids: string[] } | { folderId: string; part: number; version: number }) {
	const r = await api<DownloadResult>("/downloads", { method: "POST", json });
	const a = document.createElement("a");
	a.href = r.url;
	a.rel = "noopener";
	document.body.appendChild(a);
	a.click();
	a.remove();
	return r;
}

export function downloadZip(ids: string[]) {
	return startDownload({ ids });
}

/** 当前文件夹的全部原图，由服务端逐文件流式打包；不需要前端先加载所有分页。 */
export interface FolderDownload {
	folderId: string;
	files: number;
	skipped: number;
	bytes: number;
	parts: number;
	version: number;
}

export async function planFolderDownload(folderId: string): Promise<FolderDownload> {
	const plan = await api<Omit<FolderDownload, "folderId">>("/downloads", { method: "POST", json: { folderId, plan: true } });
	return { folderId, ...plan };
}

export function downloadFolder({ folderId, version }: FolderDownload, part: number) {
	return startDownload({ folderId, version, part });
}

/**
 * 主题的样本：1 正例，-1 反例，0 移出样本。只记录，不重新训练（点“更新”或每小时的 Cron 才会）。
 * conflicts：主题训练过时，其中标签和分类器矛盾的张数。
 */
export async function setSmartSetExamples(qc: QueryClient, setId: string, ids: string[], label: 1 | -1 | 0) {
	const res = await api<{ changed: number; conflicts: number }>(`/smart-sets/${setId}/examples`, {
		method: "POST",
		json: { ids, label },
	});
	invalidateLibrary(qc);
	return res;
}

/** 新建主题，服务端会立即查找一次。 */
export async function createSmartSet(qc: QueryClient, name: string, ids: string[]) {
	const res = await api<{ id: string; suggestions: number }>("/smart-sets", { method: "POST", json: { name, ids } });
	invalidateLibrary(qc);
	return res;
}

/** 按现在的标记重新学习，并在全库里重新查找建议（几秒钟）。 */
export async function refreshSmartSet(qc: QueryClient, setId: string) {
	const res = await api<{ suggestions: number }>(`/smart-sets/${setId}/refresh`, { method: "POST" });
	invalidateLibrary(qc);
	return res;
}

/** 主题的范围：文件夹 id（含子文件夹），空数组表示整个资料库。服务端会立即重新查找（几秒钟）。 */
export async function setSmartSetFolders(qc: QueryClient, setId: string, folders: string[]) {
	const res = await api<{ ok: true; suggestions?: number | null }>(`/smart-sets/${setId}`, {
		method: "PATCH",
		json: { folders: folders.length ? folders : null },
	});
	invalidateLibrary(qc);
	return res;
}

/** 标记为“不是重复”（pivot：只有这张和其他几张不是），undo 为 true 时撤销同样的标记。 */
export async function ignoreDuplicates(qc: QueryClient, ids: string[], pivot?: string, undo = false) {
	const res = await api<{ pairs: number }>(`/duplicates/${undo ? "unignore" : "ignore"}`, { method: "POST", json: { ids, pivot } });
	void qc.invalidateQueries({ queryKey: ["duplicates"] });
	return res;
}
