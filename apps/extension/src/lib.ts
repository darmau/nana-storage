export interface Settings {
	siteOrigin: string;
	folderId: string | null;
	folderPath: string;
}

export const DEFAULT_SETTINGS: Settings = { siteOrigin: "", folderId: null, folderPath: "根目录" };

export interface Folder {
	id: string;
	parent_id: string | null;
	name: string;
}

export interface FolderOption {
	id: string;
	path: string;
}

/** Nana 部署在域名根目录；只保存 origin，避免把 API 地址或页面路径当成站点地址。 */
export function normalizeSiteOrigin(value: string): string | null {
	try {
		const url = new URL(value.trim());
		if ((url.protocol !== "https:" && url.protocol !== "http:") || url.username || url.password) return null;
		return url.origin;
	} catch {
		return null;
	}
}

/** 把 folders 表的平铺行变成有完整路径的选项；异常环或孤儿不会导致死循环。 */
export function folderOptions(folders: Folder[]): FolderOption[] {
	const byId = new Map(folders.map((folder) => [folder.id, folder]));
	const cache = new Map<string, string | null>();
	const pathOf = (folder: Folder, seen = new Set<string>()): string | null => {
		const cached = cache.get(folder.id);
		if (cached !== undefined) return cached;
		if (seen.has(folder.id)) return null;
		seen.add(folder.id);
		if (!folder.parent_id) {
			cache.set(folder.id, folder.name);
			return folder.name;
		}
		const parent = byId.get(folder.parent_id);
		const parentPath = parent ? pathOf(parent, seen) : null;
		const path = parentPath ? `${parentPath} / ${folder.name}` : null;
		cache.set(folder.id, path);
		return path;
	};
	return folders
		.map((folder) => ({ id: folder.id, path: pathOf(folder) }))
		.filter((option): option is FolderOption => option.path !== null)
		.sort((a, b) => a.path.localeCompare(b.path, "zh-CN"));
}

export function folderListFromResponse(body: unknown): Folder[] {
	if (!body || typeof body !== "object" || !("items" in body) || !Array.isArray(body.items)) {
		throw new Error("文件夹接口返回格式不正确");
	}
	return body.items as Folder[];
}

export function targetUrl(settings: Settings): string | null {
	if (!settings.siteOrigin) return null;
	const path = settings.folderId ? `/folders/${settings.folderId}` : "/folders/root";
	return new URL(path, settings.siteOrigin).href;
}

export function folderMenu(folders: Folder[]) {
	const children = new Map<string | null, Folder[]>();
	for (const folder of folders) {
		const siblings = children.get(folder.parent_id) ?? [];
		siblings.push(folder);
		children.set(folder.parent_id, siblings);
	}
	const items = [{ id: "save:", parentId: "choose", title: "保存到根目录" }];
	function append(parent: string | null, parentId: string) {
		const siblings = children.get(parent) ?? [];
		for (const { id, name } of siblings.sort((a, b) => a.name.localeCompare(b.name, "zh-CN"))) {
			if (children.has(id)) {
				const branch = "branch:" + id;
				items.push({ id: branch, parentId, title: name });
				items.push({ id: "save:" + id, parentId: branch, title: "保存到此文件夹" });
				append(id, branch);
			} else {
				items.push({ id: "save:" + id, parentId, title: name });
			}
		}
	}
	append(null, "choose");
	return items;
}
