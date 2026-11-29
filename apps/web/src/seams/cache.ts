import { SEAM_MODEL, type SeamFeature, type SeamPair } from "./detector";

const DB_NAME = "nana-horizontal-seams";
const FEATURES = "features";
const IGNORES = "ignores";

export const seamFeatureKey = (id: string, rev: number) => `${SEAM_MODEL}:${id}:${rev}`;
export const seamPairKey = (leftId: string, rightId: string) => `${leftId}:${rightId}`;

function openDB(): Promise<IDBDatabase> {
	return new Promise((resolve, reject) => {
		const req = indexedDB.open(DB_NAME, 1);
		req.onupgradeneeded = () => {
			const db = req.result;
			if (!db.objectStoreNames.contains(FEATURES)) db.createObjectStore(FEATURES);
			if (!db.objectStoreNames.contains(IGNORES)) db.createObjectStore(IGNORES);
		};
		req.onsuccess = () => resolve(req.result);
		req.onerror = () => reject(req.error);
	});
}

async function openStore(mode: IDBTransactionMode, name: string): Promise<{ tx: IDBTransaction; store: IDBObjectStore }> {
	const db = await openDB();
	const tx = db.transaction(name, mode);
	// 用事件监听而不是 oncomplete 属性：completed() 会接管后者，连接关闭仍然要执行。
	tx.addEventListener("complete", () => db.close());
	tx.addEventListener("error", () => db.close());
	tx.addEventListener("abort", () => db.close());
	return { tx, store: tx.objectStore(name) };
}

const request = <T>(req: IDBRequest<T>) =>
	new Promise<T>((resolve, reject) => {
		req.onsuccess = () => resolve(req.result);
		req.onerror = () => reject(req.error);
	});

const completed = (tx: IDBTransaction) =>
	new Promise<void>((resolve, reject) => {
		tx.oncomplete = () => resolve();
		tx.onerror = () => reject(tx.error);
		tx.onabort = () => reject(tx.error);
	});

/** 缓存不可用时扫描仍然可以进行，只是下次需要重新读取缩略图。 */
export async function loadCachedFeatures(ids: { id: string; rev: number }[]): Promise<Map<string, SeamFeature>> {
	const out = new Map<string, SeamFeature>();
	try {
		const { store: objectStore } = await openStore("readonly", FEATURES);
		await Promise.all(
			ids.map(async ({ id, rev }) => {
				const value = await request(objectStore.get(seamFeatureKey(id, rev)) as IDBRequest<SeamFeature | undefined>);
				if (value) out.set(id, value);
			}),
		);
	} catch {
		// 隐私模式或存储空间不足：退回无缓存扫描。
	}
	return out;
}

export async function saveCachedFeatures(features: SeamFeature[]): Promise<void> {
	if (!features.length) return;
	try {
		const { tx, store: objectStore } = await openStore("readwrite", FEATURES);
		for (const f of features) objectStore.put(f, seamFeatureKey(f.id, f.rev));
		await completed(tx);
	} catch {
		// 缓存只是优化，不影响扫描结果。
	}
}

export async function loadIgnoredPairs(): Promise<Set<string>> {
	try {
		const { store: objectStore } = await openStore("readonly", IGNORES);
		const keys = await request(objectStore.getAllKeys());
		return new Set(keys.map(String));
	} catch {
		return new Set();
	}
}

export async function ignoreHorizontalPair(pair: Pick<SeamPair, "leftId" | "rightId">): Promise<void> {
	try {
		const { tx, store: objectStore } = await openStore("readwrite", IGNORES);
		objectStore.put(Date.now(), seamPairKey(pair.leftId, pair.rightId));
		await completed(tx);
	} catch {
		// 当前界面仍会移除这组；无法持久化不影响其他操作。
	}
}
