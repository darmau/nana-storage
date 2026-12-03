import { jsonResponse, NanaError, nanaFetch } from "./api";
import { DEFAULT_SETTINGS, targetUrl, type Settings } from "./lib";

const MENU_ID = "save-to-nana";
const SETTINGS_KEY = "settings";

async function settings(): Promise<Settings> {
	const stored = await chrome.storage.local.get(SETTINGS_KEY);
	return { ...DEFAULT_SETTINGS, ...(stored[SETTINGS_KEY] as Partial<Settings> | undefined) };
}

async function updateMenu() {
	const current = await settings();
	chrome.contextMenus.update(MENU_ID, { title: `保存到 Nana：${current.folderPath}` }).catch(() => {});
}

chrome.runtime.onInstalled.addListener(() => {
	chrome.contextMenus.create({ id: MENU_ID, title: "保存到 Nana", contexts: ["image"] }, () => {
		void chrome.runtime.lastError;
		void updateMenu();
	});
});
chrome.runtime.onStartup.addListener(() => void updateMenu());
chrome.runtime.onMessage.addListener((message: unknown) => {
	if (typeof message === "object" && message && "type" in message && message.type === "target-changed") void updateMenu();
});

function notify(title: string, message: string, action = false) {
	const id = `nana-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
	chrome.notifications.create(id, {
		type: "basic",
		iconUrl: "icon.png",
		title,
		message,
		buttons: action ? [{ title: "打开目标文件夹" }] : undefined,
	});
}

async function openTarget(login = false) {
	const current = await settings();
	const url = login ? current.siteOrigin || undefined : targetUrl(current) || undefined;
	if (url) await chrome.tabs.create({ url });
}

chrome.notifications.onClicked.addListener(() => void openTarget());
chrome.notifications.onButtonClicked.addListener(() => void openTarget());

async function importImage(imageUrl: string) {
	const current = await settings();
	if (!current.siteOrigin) {
		notify("还没有设置 Nana", "请点击浏览器工具栏里的插件图标，填写 Nana 地址并选择文件夹。");
		return;
	}
	try {
		const response = await nanaFetch(current.siteOrigin, "/imports/image", {
			method: "POST",
			headers: { "Content-Type": "application/json", "X-Requested-With": "nana" },
			body: JSON.stringify({ url: imageUrl, folderId: current.folderId, tzOffsetMin: -new Date().getTimezoneOffset() }),
		});
		const result = await jsonResponse<{ status: "imported" | "duplicate" }>(response);
		if (result.status === "duplicate") notify("图片已存在", `没有重复保存到「${current.folderPath}」。`);
		else notify("已保存到 Nana", `目标：${current.folderPath}`);
	} catch (error) {
		if (error instanceof NanaError && error.auth) {
			notify("Nana 登录已过期", "请打开 Nana 完成登录，然后重新保存图片。", true);
			return;
		}
		if (error instanceof NanaError && error.code === "network") {
			notify("连不上 Nana", "请检查 Nana 地址和网络连接；也可以在 Nana 页面粘贴图片本地上传。", true);
			return;
		}
		notify("链接导入失败，改用本地上传", "先在原网页右键图片并选择“复制图片”，再点击此通知打开目标文件夹，按 Cmd/Ctrl + V。", true);
	}
}

chrome.contextMenus.onClicked.addListener((info) => {
	if (info.menuItemId === MENU_ID && info.srcUrl) void importImage(info.srcUrl);
});
