import { fetchFolders, NanaError } from "./api";
import { DEFAULT_SETTINGS, normalizeSiteOrigin, targetUrl, type Settings } from "./lib";

const SETTINGS_KEY = "settings";
const siteInput = document.querySelector<HTMLInputElement>("#site")!;
const connectButton = document.querySelector<HTMLButtonElement>("#connect")!;
const refreshButton = document.querySelector<HTMLButtonElement>("#refresh")!;
const openButton = document.querySelector<HTMLButtonElement>("#open")!;
const status = document.querySelector<HTMLParagraphElement>("#status")!;

let current: Settings = { ...DEFAULT_SETTINGS };

function show(message: string, error = false) {
	status.textContent = message;
	status.classList.toggle("error", error);
}

async function loadFolders() {
	if (!current.siteOrigin) return;
	show("正在读取文件夹…");
	connectButton.disabled = true;
	refreshButton.disabled = true;
	try {
		const folders = await fetchFolders(current.siteOrigin);
		await chrome.storage.local.set({ folderCache: { origin: current.siteOrigin, folders } });
		show("已连接，右键图片即可选择文件夹。");
	} catch (error) {
		refreshButton.disabled = false;
		if (error instanceof NanaError && error.auth) show("需要登录 Nana。请点击“打开目标文件夹”完成登录后再连接。", true);
		else if (error instanceof NanaError && error.code === "network") show("连不上 Nana，请检查地址、站点权限和网络。", true);
		else show("读取文件夹失败，请稍后重试。", true);
	} finally {
		connectButton.disabled = false;
		refreshButton.disabled = !current.siteOrigin;
	}
}

connectButton.addEventListener("click", () => {
	void (async () => {
		const origin = normalizeSiteOrigin(siteInput.value);
		if (!origin) {
			show("请输入完整的 http(s) Nana 地址。", true);
			return;
		}
		const granted = await chrome.permissions.request({ origins: [`${origin}/*`] });
		if (!granted) {
			show("没有站点访问权限，插件无法连接 Nana。", true);
			return;
		}
		if (origin !== current.siteOrigin) {
			current = { ...DEFAULT_SETTINGS, siteOrigin: origin };
			await chrome.storage.local.set({ settings: current, folderCache: null });
		}
		await loadFolders();
	})();
});

refreshButton.addEventListener("click", () => void loadFolders());
openButton.addEventListener("click", () => {
	const url = targetUrl(current) || normalizeSiteOrigin(siteInput.value);
	if (url) void chrome.tabs.create({ url });
	else show("请先填写并连接 Nana 地址。", true);
});

void (async () => {
	const stored = await chrome.storage.local.get(SETTINGS_KEY);
	current = { ...DEFAULT_SETTINGS, ...(stored[SETTINGS_KEY] as Partial<Settings> | undefined) };
	siteInput.value = current.siteOrigin;
	if (current.siteOrigin) await loadFolders();
})();
