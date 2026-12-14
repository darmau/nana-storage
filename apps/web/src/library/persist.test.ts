import type { Query } from "@tanstack/react-query";
import { describe, expect, it } from "vitest";
import { kind } from "./persist";

/** kind 只看 queryKey 和 state.status / data，造一个最小的假 Query 就够。 */
const q = (queryKey: unknown[], ok = true) =>
	({ queryKey, state: { status: ok ? "success" : "pending", data: ok ? {} : undefined } }) as unknown as Query;

describe("persist kind（IndexedDB 持久化白名单）", () => {
	it("存分页列表、文件夹详情 / 树、时间线、相册、存储统计", () => {
		expect(kind(q(["list", "favorites"]))).toBe("list");
		expect(kind(q(["folders", "f1"]))).toBe("folder");
		expect(kind(q(["folders", "tree"]))).toBe("folder");
		expect(kind(q(["timeline", "buckets"]))).toBe("other");
		expect(kind(q(["timeline", "month", "2026-12"]))).toBe("month");
		expect(kind(q(["albums"]))).toBe("other");
		expect(kind(q(["storage-summary"]))).toBe("other");
	});
	it("存人物列表（含隐藏列表）和主题列表", () => {
		expect(kind(q(["people", "list", false]))).toBe("other");
		expect(kind(q(["people", "list", true]))).toBe("other");
		expect(kind(q(["smart-sets"]))).toBe("other");
	});
	it("不存和当前时间有关或按需的查询", () => {
		expect(kind(q(["folders", "f1", "unfinished"]))).toBeNull();
		expect(kind(q(["people", "p1"]))).toBeNull(); // 人物详情
		expect(kind(q(["people", "asset", "a1"]))).toBeNull(); // 照片的人脸（scanned 随处理变化）
		expect(kind(q(["people", "folder", "f1"]))).toBeNull();
		expect(kind(q(["smart-sets", "s1"]))).toBeNull(); // 主题详情
		expect(kind(q(["smart-sets", "s1", "examples"]))).toBeNull();
		expect(kind(q(["stack", "s1", "2026-12-01"]))).toBeNull();
		expect(kind(q(["asset", "a1"]))).toBeNull();
		expect(kind(q(["trash", "status"]))).toBeNull();
	});
	it("没成功的查询不存", () => {
		expect(kind(q(["list", "favorites"], false))).toBeNull();
		expect(kind(q(["timeline", "buckets"], false))).toBeNull();
	});
});
