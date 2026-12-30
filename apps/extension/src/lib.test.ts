import { describe, expect, it } from "vitest";
import { folderListFromResponse, folderMenu, folderOptions, normalizeSiteOrigin, targetUrl } from "./lib";

describe("extension settings", () => {
	it("normalizes the Nana site to an http(s) origin", () => {
		expect(normalizeSiteOrigin(" https://photos.example.com/folders/root?x=1 ")).toBe("https://photos.example.com");
		expect(normalizeSiteOrigin("http://localhost:8787/api")).toBe("http://localhost:8787");
		expect(normalizeSiteOrigin("javascript:alert(1)")).toBeNull();
		expect(normalizeSiteOrigin("https://user:pass@example.com")).toBeNull();
		expect(normalizeSiteOrigin("not a url")).toBeNull();
	});

	it("builds sorted folder paths and ignores cycles", () => {
		expect(
			folderOptions([
				{ id: "b", parent_id: "a", name: "东京" },
				{ id: "a", parent_id: null, name: "旅行" },
				{ id: "c", parent_id: null, name: "灵感" },
				{ id: "d", parent_id: "d", name: "坏数据" },
			]),
		).toEqual([
			{ id: "c", path: "灵感" },
			{ id: "a", path: "旅行" },
			{ id: "b", path: "旅行 / 东京" },
		]);
	});

	it("reads the folders API items field and rejects an unexpected shape", () => {
		const items = [{ id: "a", parent_id: null, name: "旅行" }];
		expect(folderListFromResponse({ items })).toEqual(items);
		expect(() => folderListFromResponse({ folders: items })).toThrow("文件夹接口返回格式不正确");
	});

	it("opens the selected folder", () => {
		expect(targetUrl({ siteOrigin: "https://photos.example.com", folderId: "abc", folderPath: "旅行" })).toBe(
			"https://photos.example.com/folders/abc",
		);
		expect(targetUrl({ siteOrigin: "https://photos.example.com", folderId: null, folderPath: "根目录" })).toBe(
			"https://photos.example.com/folders/root",
		);
	});
});

it("offers root, intermediate folders and leaves in parent-first order", () => {
	expect(folderMenu([
		{ id: "c", parent_id: "b", name: "东京" },
		{ id: "a", parent_id: null, name: "旅行" },
		{ id: "b", parent_id: "a", name: "日本" },
		{ id: "d", parent_id: "d", name: "循环" },
		{ id: "e", parent_id: "missing", name: "孤立" },
	])).toEqual([
		{ id: "save:", parentId: "choose", title: "保存到根目录" },
		{ id: "branch:a", parentId: "choose", title: "旅行" },
		{ id: "save:a", parentId: "branch:a", title: "保存到此文件夹" },
		{ id: "branch:b", parentId: "branch:a", title: "日本" },
		{ id: "save:b", parentId: "branch:b", title: "保存到此文件夹" },
		{ id: "save:c", parentId: "branch:b", title: "东京" },
	]);
});
