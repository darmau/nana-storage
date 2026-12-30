import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { PURGE_BATCH } from "@nana/shared";
import { deleteTrashedAssets } from "../src/purge";
import { resumeTrashPurge, drainTrashPurge, purgeCutoff, purgeRemaining, startTrashPurge } from "../src/trash-purge";

const id = (n: number) => `TP${String(n).padStart(24, "0")}`;

async function seed(n: number, deletedAt: number) {
	await env.DB.batch([
		env.DB.prepare(
			"INSERT INTO assets (id, kind, status, deleted_at, created_at, updated_at) VALUES (?, 'photo', 'ready', ?, 0, 0)",
		).bind(id(n), deletedAt),
		env.DB.prepare(
			"INSERT INTO asset_files (id, asset_id, role, r2_key, mime, size, created_at) VALUES (?, ?, 'original', ?, 'image/jpeg', 3, 0)",
		).bind(`F${n}`, id(n), `o/${id(n)}/F${n}`),
	]);
	await env.PHOTOS.put(`o/${id(n)}/F${n}`, "abc");
}

const assetCount = () => env.DB.prepare("SELECT COUNT(*) AS n FROM assets").first<{ n: number }>().then((r) => r?.n ?? 0);

beforeEach(async () => {
	await env.DB.batch([
		env.DB.prepare("DELETE FROM trash_purge"),
		env.DB.prepare("DELETE FROM asset_files"),
		env.DB.prepare("DELETE FROM assets"),
	]);
});

describe("startTrashPurge", () => {
	it("records a cutoff and enqueues enough messages to drain the whole trash", async () => {
		await seed(1, Date.now());
		await seed(2, Date.now());
		const sent: number[] = [];
		const e = {
			...env,
			PURGE: { sendBatch: async (msgs: { body: unknown }[]) => void sent.push(msgs.length) },
		} as unknown as Env;
		expect(await startTrashPurge(e)).toEqual({ active: true, remaining: 2 });
		expect((await purgeCutoff(env))!.cutoff).toBeGreaterThan(0);
		expect(await purgeRemaining(env, (await purgeCutoff(env))!.cutoff)).toBe(2);
		// 2 张 → ceil(2/1000)=1 批 + 1 条收尾消息
		expect(sent.reduce((a, b) => a + b, 0)).toBe(Math.ceil(2 / PURGE_BATCH) + 1);
	});

	it("returns inactive without creating a row when the trash is empty", async () => {
		expect(await startTrashPurge(env)).toEqual({ active: false, remaining: 0 });
		expect(await purgeCutoff(env)).toBeNull();
	});
});

describe("drainTrashPurge", () => {
	it("deletes a batch and clears the state once nothing is left", async () => {
		await seed(1, Date.now());
		await seed(2, Date.now());
		await seed(3, Date.now());
		await startTrashPurge(env);

		await drainTrashPurge(env);
		expect(await assetCount()).toBe(0); // 一批最多 1000 张，3 张一次删完
		expect(await purgeCutoff(env)).not.toBeNull(); // 还没轮到收尾消息，状态还在

		await drainTrashPurge(env); // 收尾：没有剩余 → 清掉状态
		expect(await purgeCutoff(env)).toBeNull();
	});

	it("only deletes items trashed before the cutoff, leaving later ones alone", async () => {
		const before = Date.now() - 1000;
		await seed(1, before);
		await startTrashPurge(env); // cutoff = 现在
		await seed(2, Date.now() + 60_000); // 清空之后才进回收站的，不受影响

		await drainTrashPurge(env);
		await drainTrashPurge(env); // 收尾：只剩 cutoff 之后的，算“没有剩余”
		const rows = await env.DB.prepare("SELECT id FROM assets").all<{ id: string }>();
		expect(rows.results.map((r) => r.id)).toEqual([id(2)]);
		expect(await purgeCutoff(env)).toBeNull();
	});
});

it("leaves restored objects alone even if their IDs were already selected", async () => {
	await seed(1, 1);
	await env.DB.prepare("UPDATE assets SET deleted_at = NULL WHERE id = ?").bind(id(1)).run();
	expect(await deleteTrashedAssets(env, [id(1)], 2)).toBe(0);
	expect(await env.PHOTOS.head(`o/${id(1)}/F1`)).not.toBeNull();
});

it("renews a stalled run once, ignores obsolete deliveries and preserves its cutoff", async () => {
	await seed(1, 1);
	await seed(2, 10);
	await env.DB.prepare("INSERT INTO trash_purge(id,cutoff,started_at) VALUES (1,5,5)").run();
	let sent = 0;
	const e = { ...env, PURGE: { sendBatch: async (msgs: unknown[]) => { sent += msgs.length; } } } as unknown as Env;
	expect(await resumeTrashPurge(e, 5)).toBe(true);
	expect(await resumeTrashPurge(e, 5)).toBe(false);
	expect(sent).toBe(2);
	await drainTrashPurge(env, 5);
	expect(await assetCount()).toBe(2);
	await drainTrashPurge(env, (await purgeCutoff(env))!.started_at);
	expect(await assetCount()).toBe(1);
	expect(await env.PHOTOS.head(`o/${id(2)}/F2`)).not.toBeNull();
});
