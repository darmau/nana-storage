import { PURGE_BATCH, type PurgeMessage } from "@nana/shared";
import { deleteTrashedAssets } from "./purge";

/**
 * 清空回收站（后台队列）：
 *
 * 用户点“清空回收站”时，/api/trash/empty 在 trash_purge 表里写一行 cutoff（= 点击时刻），
 * 回收站列表据此把 deleted_at <= cutoff 的条目置灰，然后一次性往独立的 nana-purge 队列投递
 * ceil(剩余数 / PURGE_BATCH) + 1 条消息。队列串行消费（max_concurrency = 1），每条消息删一批，
 * 最后一条发现没有剩余时清掉 trash_purge 那一行并让列表缓存失效。
 *
 * 成本与上限（见 CLAUDE.md）：
 *  - 只由用户点击触发，没有 Cron、没有自我触发。消费者从不投递消息。
 *  - 每次点击最多投递 ceil(回收站张数 / PURGE_BATCH) + 1 条消息；每条消息一个消费者，串行删最多 PURGE_BATCH 张。
 *  - 队列 max_retries 很小（只覆盖 R2 / D1 的临时故障），失败重投不会启动容器、不算任何任务的尝试次数。
 *  - 进行中的状态是 D1 里的单行表（trash_purge），不依赖定时器：消费者中途被杀，消息会自动重投。
 */

/** 独立的清空队列名（wrangler.jsonc 里配置，max_concurrency = 1 保证串行，不需要锁）。 */
export const PURGE_QUEUE = "nana-purge";

/** 当前进行中的清空（没有则 null）。 */
export function purgeCutoff(env: Env) {
	return env.DB.prepare("SELECT * FROM trash_purge WHERE id = 1").first<{
		cutoff: number;
		started_at: number;
		progress_at: number;
		failures: number;
	}>();
}

/** 回收站里还没删掉的、等待清空的条目数（deleted_at <= cutoff）。 */
export async function purgeRemaining(env: Env, cutoff: number): Promise<number> {
	const row = await env.DB.prepare("SELECT COUNT(*) AS n FROM assets WHERE deleted_at IS NOT NULL AND deleted_at <= ?")
		.bind(cutoff)
		.first<{ n: number }>();
	return row?.n ?? 0;
}

/** 一次性把 count 条清空消息投递到 nana-purge 队列。只由 /trash/empty（用户点击）调用。 */
export async function enqueuePurge(env: Env, count: number, run: number): Promise<void> {
	const messages = Array.from({ length: count }, () => ({ body: { purge: true, run } satisfies PurgeMessage }));
	for (let i = 0; i < messages.length; i += 100) await env.PURGE.sendBatch(messages.slice(i, i + 100));
}

/**
 * 清空队列消费者：删掉一批（最多 PURGE_BATCH 张，按进回收站的时间从旧到新）。没有剩余时清掉状态并让列表缓存失效。
 * 出错时抛出，由 queue() 里的 msg.retry() 重投（队列 max_retries 封顶）。
 */
export async function drainTrashPurge(env: Env, run?: number): Promise<void> {
	const row = await purgeCutoff(env);
	if (!row || (run !== undefined && run !== row.started_at)) return;
	const { results } = await env.DB.prepare(
		"SELECT id FROM assets WHERE deleted_at IS NOT NULL AND deleted_at <= ? ORDER BY deleted_at LIMIT ?",
	)
		.bind(row.cutoff, PURGE_BATCH)
		.all<{ id: string }>();
	if (!results.length) {
		await env.DB.batch([
			env.DB.prepare("DELETE FROM trash_purge WHERE id = 1 AND started_at = ?").bind(row.started_at),
			env.DB.prepare("UPDATE cache_versions SET v = v + 1 WHERE name = 'library'"),
		]);
		return;
	}
	await deleteTrashedAssets(env, results.map((r) => r.id), row.cutoff);
	await env.DB.prepare("UPDATE trash_purge SET progress_at = ? WHERE started_at = ?").bind(Date.now(), row.started_at).run();
}

/**
 * 用户点“清空回收站”时调用：建 cutoff（并发点击只有一个成功），投递足够多的消息，让列表缓存失效。
 * 返回当前状态（active + 还剩多少张），供前端显示。
 */
export async function startTrashPurge(env: Env): Promise<{ active: boolean; remaining: number }> {
	const existing = await purgeCutoff(env);
	if (!existing) {
		const now = Date.now();
		const inserted = await env.DB.prepare(
			"INSERT INTO trash_purge (id, cutoff, started_at) VALUES (1, ?, ?) ON CONFLICT(id) DO NOTHING RETURNING cutoff",
		)
			.bind(now, now)
			.first<{ cutoff: number }>();
		if (inserted) {
			const n = await purgeRemaining(env, now);
			if (n === 0) {
				await env.DB.prepare("DELETE FROM trash_purge WHERE id = 1").run();
			} else {
				// 多投一条：删完（n 正好是整批时最后一条删到 0 张）后由这条发现“没有剩余”来收尾。
				try {
					await enqueuePurge(env, Math.ceil(n / PURGE_BATCH) + 1, now);
				} catch (e) {
					// 入队失败：撤掉刚写的状态行，避免留下一个没有队列消息、永远清不完的进行中状态。
					await env.DB.prepare("DELETE FROM trash_purge WHERE id = 1").run();
					throw e;
				}
				await env.DB.prepare("UPDATE cache_versions SET v = v + 1 WHERE name = 'library'").run();
			}
		}
	}
	const current = await purgeCutoff(env);
	return { active: Boolean(current), remaining: current ? await purgeRemaining(env, current.cutoff) : 0 };
}

export const PURGE_STALL_MS = 20 * 60_000;

// Only a user action can renew a stalled run. Keep the original cutoff.
export async function resumeTrashPurge(env: Env, run: number) {
	const now = Date.now();
	const row = await env.DB.prepare(
		`UPDATE trash_purge SET started_at = ?, progress_at = ?
		 WHERE started_at = ? AND MAX(progress_at, started_at) <= ? RETURNING cutoff`,
	).bind(now, now, run, now - PURGE_STALL_MS).first<{ cutoff: number }>();
	if (!row) return false;
	const n = await purgeRemaining(env, row.cutoff);
	await enqueuePurge(env, Math.ceil(n / PURGE_BATCH) + 1, now);
	return true;
}
