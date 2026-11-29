import { afterEach, describe, expect, it, vi } from "vitest";
import type { Page } from "../library/queries";
import type { TimelineItem } from "../timeline/types";
import { folderScanAssets, mergeFolderScanAssets } from "./scanner";

const item = (id: string, kind: 0 | 1 = 0): TimelineItem => [id, 300, 200, kind, "2026-11-29", null, 0, 1];
const response = (page: Page) => new Response(JSON.stringify(page), { status: 200, headers: { "Content-Type": "application/json" } });

function mockPages(pages: Record<number, Page>) {
	const calls: number[] = [];
	vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
		const offset = Number(new URL(String(input), "http://localhost").searchParams.get("offset") ?? 0);
		calls.push(offset);
		const page = pages[offset];
		if (!page) throw new Error(`Unexpected offset ${offset}`);
		return response(page);
	}));
	return calls;
}

afterEach(() => vi.unstubAllGlobals());

describe("文件夹分批扫描", () => {
	it("达到批次上限后保留准确偏移，并跳过视频", async () => {
		const calls = mockPages({
			0: { items: [item("a"), item("video", 1), item("b"), item("c")], next: null },
			3: { items: [item("c")], next: null },
		});
		const first = await folderScanAssets("folder", 0, 2);
		expect(first.assets.map((a) => a.id)).toEqual(["a", "b"]);
		expect(first.next).toBe(3);
		expect(calls).toEqual([0]);

		const second = await folderScanAssets("folder", first.next!, 2);
		expect(second.assets.map((a) => a.id)).toEqual(["c"]);
		expect(second.next).toBeNull();
		expect(calls).toEqual([0, 3]);
	});

	it("跨页读取一批，并在下一页还有照片时允许继续", async () => {
		const calls = mockPages({
			0: { items: [item("a"), item("b")], next: 2 },
			2: { items: [item("c"), item("d")], next: null },
		});
		const batch = await folderScanAssets("folder", 0, 2);
		expect(batch.assets.map((a) => a.id)).toEqual(["a", "b"]);
		expect(batch.next).toBe(2);
		expect(calls).toEqual([0, 2]);
	});

	it("合并下一批时保留已有照片和预览信息", async () => {
		mockPages({
			0: { items: [item("a"), item("b"), item("c")], next: null },
			2: { items: [item("c")], next: null },
		});
		const first = await folderScanAssets("folder", 0, 2);
		const second = await folderScanAssets("folder", first.next!, 2);
		const merged = mergeFolderScanAssets(first, second);
		expect(merged.assets.map((a) => a.id)).toEqual(["a", "b", "c"]);
		expect([...merged.items.keys()]).toEqual(["a", "b", "c"]);
		expect(merged.next).toBeNull();
	});
});
