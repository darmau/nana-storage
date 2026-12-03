import { jsonResponse, NanaError, nanaFetch } from "./api";
import { DEFAULT_SETTINGS, folderListFromResponse, folderOptions, normalizeSiteOrigin, targetUrl, type Folder, type Settings } from "./lib";

const SETTINGS_KEY = "settings";
const siteInput = document.querySelector<HTMLInputElement>("#site")!;
const connectButton = document.querySelector<HTMLButtonElement>("#connect")!;
const folderSelect = document.querySelector<HTMLSelectElement>("#folder")!;
const refreshButton = document.querySelector<HTMLButtonElement>("#refresh")!;
const openButton = document.querySelector<HTMLButtonElement>("#open")!;
const status = document.querySelector<HTMLParagraphElement>("#status")!;

let current: Settings = { ...DEFAULT_SETTINGS };

async function save(patch: Partial<Settings>) {
	current = { ...current, ...patch };
	await chrome.storage.local.set({ [SETTINGS_KEY]: current });
	chrome.runtime.sendMessage({ type: "target-changed" }).catch(() => {});
}

function show(message: string, error = false) {
	status.textContent = message;
	status.classList.toggle("error", error);
}

function fillFolders(folders: Folder[]) {
	folderSelect.replaceChildren(new Option("根目录", ""));
	for (const folder of folderOptions(folders)) folderSelect.add(new Option(folder.path, folder.id));
	const selected = current.folderId ?? "";
	if (![...folderSelect.options].some((option) => option.value === selected)) {
		void save({ folderId: null, folderPath: "根目录" });
	}
	folderSelect.value = current.folderId ?? "";
	folderSelect.disabled = false;
	refreshButton.disabled = false;
}

async function loadFolders() {
	if (!current.siteOrigin) return;
	show("正在读取文件夹…");
	connectButton.disabled = true;
	refreshButton.disabled = true;
	try {
		const response = await nanaFetch(current.siteOrigin, "/folders");
		const result = await jsonResponse<unknown>(response);
		fillFolders(folderListFromResponse(result));
		show(`已连接，当前保存到「${current.folderPath}」。`);
	} catch (error) {
		folderSelect.disabled = true;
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
		await save({ siteOrigin: origin });
		await loadFolders();
	})();
});

folderSelect.addEventListener("change", () => {
	const option = folderSelect.selectedOptions[0];
	void save({ folderId: folderSelect.value || null, folderPath: option?.textContent || "根目录" }).then(() => {
		show(`当前保存到「${current.folderPath}」。`);
	});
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
