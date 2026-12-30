import { fetchFolders, jsonResponse, NanaError, nanaFetch } from "./api";
import { DEFAULT_SETTINGS, folderMenu, folderOptions, type Folder, targetUrl, type Settings } from "./lib";

const MENU_ID = "save-to-nana";
const SETTINGS_KEY = "settings";

async function settings(): Promise<Settings> {
	const stored = await chrome.storage.local.get(SETTINGS_KEY);
	return { ...DEFAULT_SETTINGS, ...(stored[SETTINGS_KEY] as Partial<Settings> | undefined) };
}

async function cachedFolders(origin: string): Promise<Folder[] | undefined> {
	const { folderCache } = await chrome.storage.local.get("folderCache");
	const cache = folderCache as { origin: string; folders: Folder[] } | null;
	return cache?.origin === origin ? cache.folders : undefined;
}

function lastTitle(current: Settings) {
	return `保存到上次位置：${current.folderPath}`;
}

async function rebuildMenu() {
	const current = await settings();
	const folders = await cachedFolders(current.siteOrigin);
	if (current.folderId && folders) {
		const selected = folderOptions(folders ?? []).find((item) => item.id === current.folderId);
		if (!selected || selected.path !== current.folderPath) {
			current.folderId = selected?.id ?? null;
			current.folderPath = selected?.path ?? "根目录";
			await chrome.storage.local.set({ settings: current });
		}
	}
	await chrome.contextMenus.removeAll();
	const create = (id: string, title: string, parentId?: string) =>
		chrome.contextMenus.create({ id, title, parentId, contexts: ["image"] });
	create(MENU_ID, "保存到 Nana");
	if (!current.siteOrigin) return;
	create("last", lastTitle(current), MENU_ID);
	create("choose", "选择文件夹", MENU_ID);
	for (const item of folderMenu(folders ?? [])) create(item.id, item.title, item.parentId);
}

let pending = Promise.resolve();
function rebuild() {
	pending = pending.then(rebuildMenu).catch(console.error);
}

async function refresh() {
	const { siteOrigin: origin } = await settings();
	if (!origin) return;
	try {
		const folders = await fetchFolders(origin);
		if ((await settings()).siteOrigin === origin) await chrome.storage.local.set({ folderCache: { origin, folders } });
	} catch {
		// 离线或登录过期时保留上次的菜单。
	}
}

function initialize() {
	rebuild();
	void refresh();
}
chrome.runtime.onInstalled.addListener(initialize);
chrome.runtime.onStartup.addListener(initialize);
chrome.storage.local.onChanged.addListener((changes) => {
	const previous = changes.settings?.oldValue as Settings | undefined;
	const current = changes.settings?.newValue as Settings | undefined;
	if (changes.folderCache || previous?.siteOrigin !== current?.siteOrigin) {
		rebuild();
	} else if (current) {
		pending = pending.then(() => chrome.contextMenus.update("last", { title: lastTitle(current) })).catch(console.error);
	}
});

function notify(title: string, message: string, target: Settings, action = false) {
	const id = `${target.folderId ?? ""}:${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
	chrome.notifications.create(id, {
		type: "basic",
		iconUrl: "icon.png",
		title,
		message,
		buttons: action ? [{ title: "打开目标文件夹" }] : undefined,
	});
}

async function openTarget(id: string) {
	const current = await settings();
	const url = targetUrl({ ...current, folderId: id.split(":")[0] || null });
	if (url) await chrome.tabs.create({ url });
}

chrome.notifications.onClicked.addListener((id) => void openTarget(id));
chrome.notifications.onButtonClicked.addListener((id) => void openTarget(id));

async function importImage(imageUrl: string, menuId: string) {
	const current = await settings();
	if (!current.siteOrigin) {
		notify("还没有设置 Nana", "请点击浏览器工具栏里的插件图标，填写 Nana 地址并连接。", current);
		return;
	}
	if (menuId.startsWith("save:")) {
		current.folderId = menuId.slice(5) || null;
		current.folderPath = "根目录";
	}
	if (current.folderId) {
		const folders = await cachedFolders(current.siteOrigin);
		const selected = folderOptions(folders ?? []).find((item) => item.id === current.folderId);
		if (!selected) {
			notify("找不到目标文件夹", "请打开插件刷新文件夹，再从右键菜单选择。", current);
			return;
		}
		current.folderPath = selected.path;
	}
	try {
		const response = await nanaFetch(current.siteOrigin, "/imports/image", {
			method: "POST",
			headers: { "Content-Type": "application/json", "X-Requested-With": "nana" },
			body: JSON.stringify({ url: imageUrl, folderId: current.folderId, tzOffsetMin: -new Date().getTimezoneOffset() }),
		});
		const result = await jsonResponse<{ status: "imported" | "duplicate" }>(response);
		if (result.status === "imported" && (await settings()).siteOrigin === current.siteOrigin) {
			await chrome.storage.local.set({ settings: current }).catch(console.error);
		}
		if (result.status === "duplicate") notify("图片已存在", `没有重复保存到「${current.folderPath}」。`, current);
		else notify("已保存到 Nana", `目标：${current.folderPath}`, current);
	} catch (error) {
		if (error instanceof NanaError && error.auth) {
			notify("Nana 登录已过期", "请打开 Nana 完成登录，然后重新保存图片。", current, true);
			return;
		}
		if (error instanceof NanaError && error.code === "network") {
			notify("连不上 Nana", "请检查 Nana 地址和网络连接；也可以在 Nana 页面粘贴图片本地上传。", current, true);
			return;
		}
		notify("链接导入失败，改用本地上传", "先在原网页右键图片并选择“复制图片”，再点击此通知打开目标文件夹，按 Cmd/Ctrl + V。", current, true);
	}
}

chrome.contextMenus.onClicked.addListener((info) => {
	const id = String(info.menuItemId);
	if (info.srcUrl && (id === MENU_ID || id === "last" || id.startsWith("save:"))) void importImage(info.srcUrl, id);
});
