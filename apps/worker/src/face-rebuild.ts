import { Hono, type MiddlewareHandler } from "hono";
import { z } from "zod";
import { FACE_DIMS, FACE_MIN_PX, FACE_MIN_SCORE } from "@nana/shared";
import { ASSIGNED, FACE_STATE, faceIndex, indexFaces, recognizeFace } from "./people";
import { asInt8 } from "./similar";
import { ulid } from "./ulid";

/**
 * 全库人物归属重建。只复用 D1 里已有的人脸向量，不调用容器、不重算模型。
 * 运行由用户打开页面后逐批触发；关闭页面或暂停就停止，之后可以从快照队列继续。
 * 每批都是独立的：中断最多重做一小批，不会留下没有快照的归属修改。
 */

type Bindings = { Bindings: Env };
export const faceRebuilds = new Hono<Bindings>();
const ID = z.string().regex(/^[0-9A-Z]{26}$/);
const VISIBLE = "a.deleted_at IS NULL AND a.status = 'ready'";
const PREPARE_BATCH = 250;
const RECOGNIZE_BATCH = 100;
const MAX_BATCH = 300;

// Recognition awaits external calls between D1 writes. Serialize it with undo,
// including across tabs. A terminated request cannot leave a permanent lock.
const exclusiveBatch: MiddlewareHandler<Bindings> = async (c, next) => {
	const id = ID.parse(c.req.param("id"));
	const now = Date.now();
	const until = now + 15 * 60_000;
	const lease = await c.env.DB.prepare(
		"UPDATE face_rebuilds SET busy_until = ? WHERE id = ? AND busy_until <= ? RETURNING id",
	).bind(until, id, now).first();
	if (!lease) {
		if (!(await getRun(c.env, id))) return c.json({ error: "not found" }, 404);
		return c.json({ error: "rebuild busy" }, 409);
	}
	try {
		await next();
	} finally {
		await c.env.DB.prepare("UPDATE face_rebuilds SET busy_until = 0 WHERE id = ? AND busy_until = ?").bind(id, until).run();
	}
};

interface RunRow {
	id: string;
	status: "preparing" | "running" | "paused" | "done" | "reverted";
	paused_from: "preparing" | "running" | null;
	total: number;
	processed: number;
	rollback_after: string | null;
	restored: number;
	skipped: number;
	unassigned_after: string | null;
	unassigned_done: number;
	created_at: number;
	updated_at: number;
	completed_at: number | null;
	reverted_at: number | null;
}
const runJson = (r: RunRow) => ({
	id: r.id,
	status: r.status,
	pausedFrom: r.paused_from,
	undoing: r.rollback_after !== null,
	undone: r.restored + r.skipped,
	total: r.total,
	processed: r.processed,
	createdAt: r.created_at,
	updatedAt: r.updated_at,
	completedAt: r.completed_at,
	revertedAt: r.reverted_at,
});
const getRun = (env: Env, id: string) => env.DB.prepare("SELECT * FROM face_rebuilds WHERE id = ?").bind(id).first<RunRow>();

faceRebuilds.get("/face-rebuilds/active", async (c) => {
	const run = await c.env.DB.prepare("SELECT * FROM face_rebuilds WHERE status != 'reverted' ORDER BY created_at DESC LIMIT 1").first<RunRow>();
	return c.json({ run: run ? runJson(run) : null });
});

faceRebuilds.get("/face-rebuilds/:id", async (c) => {
	const run = await getRun(c.env, ID.parse(c.req.param("id")));
	if (!run) return c.json({ error: "not found" }, 404);
	return c.json({ run: runJson(run) });
});

/** 建立运行级元数据；真正的逐脸快照在后面的 PREPARE_BATCH 小批里写入。 */
faceRebuilds.post("/face-rebuilds", async (c) => {
	if (!faceIndex(c.env)) return c.json({ error: "face index unavailable" }, 503);
	const active = await c.env.DB.prepare("SELECT 1 FROM face_rebuilds WHERE status IN ('preparing', 'running', 'paused') LIMIT 1").first();
	if (active) return c.json({ error: "face rebuild already active" }, 409);
	const id = ulid();
	const now = Date.now();
	await c.env.DB.prepare("INSERT INTO face_rebuilds (id, status, created_at, updated_at) VALUES (?, 'preparing', ?, ?)").bind(id, now, now).run();
	await c.env.DB.batch([
		c.env.DB.prepare(
			`INSERT INTO face_rebuild_people (run_id, person_id, priority, person_count)
			 SELECT ?, p.id, CASE WHEN p.favorite = 1 THEN 1 WHEN p.name IS NOT NULL THEN 2 ELSE 3 END,
			        COUNT(DISTINCT CASE WHEN a.id IS NOT NULL THEN f.asset_id END)
			 FROM people p LEFT JOIN faces f ON f.person_id = p.id
			 LEFT JOIN assets a ON a.id = f.asset_id AND ${VISIBLE}
			 GROUP BY p.id`,
		).bind(id),
		// 没有新手动标注或锚点的人物才需要旧种子；有可信数据的人物完全从可信数据出发。
		c.env.DB.prepare(
			`WITH ranked AS (
			   SELECT f.id, ROW_NUMBER() OVER (
			     PARTITION BY f.person_id
			     ORDER BY f.px * f.score * MIN(f.sharpness, 200) DESC, f.id
			   ) AS rn
			   FROM faces f JOIN assets a ON a.id = f.asset_id
			   WHERE f.person_id IS NOT NULL AND f.assigned = ${ASSIGNED.auto} AND f.masked = 0
			     AND f.state != ${FACE_STATE.ignored} AND ${VISIBLE}
			     AND NOT EXISTS (SELECT 1 FROM faces m WHERE m.person_id = f.person_id AND m.assigned = ${ASSIGNED.manual})
			     AND NOT EXISTS (SELECT 1 FROM face_anchors an WHERE an.person_id = f.person_id)
			 )
			 INSERT INTO face_rebuild_seeds (run_id, face_id)
			 SELECT ?, id FROM ranked WHERE rn <= 3`,
		).bind(id),
	]);
	const run = await getRun(c.env, id);
	return c.json({ run: runJson(run!) });
});

interface PrepareRow {
	id: string;
	person_id: string | null;
	assigned: number;
	state: number;
}

interface PreparePersonRow {
	person_id: string;
	priority: number;
	person_count: number;
	prepared_after: string | null;
}

/**
 * 只扫当前人物（或未归类脸）的下一小段。CROSS JOIN 强制从游标索引出发，
 * 不再像旧查询那样每批扫完整个 assets 并做全局排序。
 * NOT EXISTS 仍保留：从旧版本升级时游标为空，已经写入的快照必须跳过。
 */
async function prepareCandidates(env: Env, run: RunRow, person: PreparePersonRow | null): Promise<PrepareRow[]> {
	const after = person ? person.prepared_after : run.unassigned_after;
	const binds: (string | number | null)[] = person ? [person.person_id] : [];
	if (after !== null) binds.push(after);
	binds.push(run.id, run.id, PREPARE_BATCH);
	const { results } = await env.DB.prepare(
		`SELECT f.id, f.person_id, f.assigned, f.state
		 FROM faces f INDEXED BY faces_person_prepare CROSS JOIN assets a ON a.id = f.asset_id
		 WHERE ${person ? "f.person_id = ?" : "f.person_id IS NULL"}
		   ${after === null ? "" : "AND f.id > ?"}
		   AND f.masked = 0 AND f.state != ${FACE_STATE.ignored} AND f.assigned != ${ASSIGNED.manual} AND ${VISIBLE}
		   AND NOT EXISTS (SELECT 1 FROM face_rebuild_seeds s WHERE s.run_id = ? AND s.face_id = f.id)
		   AND NOT EXISTS (SELECT 1 FROM face_rebuild_faces q WHERE q.run_id = ? AND q.face_id = f.id)
		 ORDER BY f.id LIMIT ?`,
	).bind(...binds).all<PrepareRow>();
	return results;
}

/** 每次最多快照并重置 PREPARE_BATCH 张；每个人物都有独立、可续跑的游标。 */
async function prepareBatch(env: Env, run: RunRow): Promise<void> {
	const person = await env.DB.prepare(
		`SELECT person_id, priority, person_count, prepared_after FROM face_rebuild_people
		 WHERE run_id = ? AND prepared_done = 0
		 ORDER BY priority, person_count DESC, person_id LIMIT 1`,
	).bind(run.id).first<PreparePersonRow>();
	const results = person || !run.unassigned_done ? await prepareCandidates(env, run, person ?? null) : [];
	const now = Date.now();

	if (!results.length) {
		if (person) {
			// 空人物也要推进 updated_at：前端据此继续下一个人物，不会在相同进度上停住。
			await env.DB.batch([
				env.DB.prepare("UPDATE face_rebuild_people SET prepared_done = 1 WHERE run_id = ? AND person_id = ?").bind(run.id, person.person_id),
				env.DB.prepare("UPDATE face_rebuilds SET updated_at = ? WHERE id = ?").bind(now, run.id),
			]);
		} else {
			await env.DB.prepare(
				`UPDATE face_rebuilds SET status = 'running', paused_from = NULL, unassigned_done = 1, updated_at = ?
				 WHERE id = ? AND status = 'preparing'`,
			).bind(now, run.id).run();
		}
		return;
	}

	const priority = person?.priority ?? 4;
	const personCount = person?.person_count ?? 0;
	for (let i = 0; i < results.length; i += 100) {
		const chunk = results.slice(i, i + 100);
		await env.DB.batch(chunk.flatMap((f) => [
			env.DB.prepare(
				`INSERT INTO face_rebuild_faces
				 (run_id, face_id, previous_person_id, previous_assigned, previous_state, priority, person_count)
				 VALUES (?, ?, ?, ?, ?, ?, ?)`,
			).bind(run.id, f.id, f.person_id, f.assigned, f.state, priority, personCount),
			env.DB.prepare(
				`UPDATE faces SET person_id = NULL, assigned = ${ASSIGNED.none},
				   state = CASE WHEN masked = 0 AND score >= ${FACE_MIN_SCORE} AND px >= ${FACE_MIN_PX}
				         THEN ${FACE_STATE.pending} ELSE ${FACE_STATE.ignored} END
				 WHERE id = ? AND assigned != ${ASSIGNED.manual}`,
			).bind(f.id),
		]));
	}

	// 游标只在快照成功后前进；若请求在两次写入之间中断，NOT EXISTS 会跳过旧快照并安全续跑。
	const after = results.at(-1)!.id;
	if (person) {
		await env.DB.batch([
			env.DB.prepare("UPDATE face_rebuild_people SET prepared_after = ? WHERE run_id = ? AND person_id = ?").bind(after, run.id, person.person_id),
			env.DB.prepare("UPDATE face_rebuilds SET total = total + ?, updated_at = ? WHERE id = ?").bind(results.length, now, run.id),
		]);
	} else {
		await env.DB.prepare(
			"UPDATE face_rebuilds SET total = total + ?, unassigned_after = ?, updated_at = ? WHERE id = ?",
		).bind(results.length, after, now, run.id).run();
	}
}

interface RecognitionRow {
	face_id: string;
	embedding: ArrayBuffer;
	indexed: number;
}

/** 按快照里的固定优先级识别一批。推迟的脸算已处理，之后仍由现有 Cron 做最后判断。 */
async function recognizeBatch(env: Env, run: RunRow, batch: number): Promise<void> {
	const { results } = await env.DB.prepare(
		`SELECT q.face_id, f.embedding, f.indexed FROM face_rebuild_faces q JOIN faces f ON f.id = q.face_id
		 WHERE q.run_id = ? AND q.processed = 0
		 ORDER BY q.priority, q.person_count DESC, q.face_id LIMIT ?`,
	).bind(run.id, batch).all<RecognitionRow>();
	if (!results.length) {
		await env.DB.prepare(
			`UPDATE face_rebuilds SET status = 'done', paused_from = NULL, completed_at = ?, updated_at = ? WHERE id = ? AND status = 'running'`,
		).bind(Date.now(), Date.now(), run.id).run();
		await env.DB.prepare("DELETE FROM people WHERE name IS NULL AND NOT EXISTS (SELECT 1 FROM faces f WHERE f.person_id = people.id)").run();
		return;
	}
	const vectors = results.map((r) => ({ id: r.face_id, embedding: asInt8(r.embedding), indexed: r.indexed }));
	const broken = vectors.filter((v) => v.embedding.length !== FACE_DIMS);
	if (broken.length) {
		await env.DB.batch(broken.map((v) => env.DB.prepare(`UPDATE faces SET state = ${FACE_STATE.ignored} WHERE id = ?`).bind(v.id)));
	}
	const missing = vectors.filter((v) => v.embedding.length === FACE_DIMS && !v.indexed);
	if (missing.length && !(await indexFaces(env, missing))) throw new Error("face index unavailable");
	for (const f of vectors) {
		if (f.embedding.length !== FACE_DIMS) continue;
		// 单张失败让整批停止并保留 processed = 0；下一次安全重试，不跳过无法读取的向量。
		await recognizeFace(env, f.id, false);
	}
	await env.DB.batch([
		...results.map((f) => env.DB.prepare("UPDATE face_rebuild_faces SET processed = 1 WHERE run_id = ? AND face_id = ?").bind(run.id, f.face_id)),
		env.DB.prepare("UPDATE face_rebuilds SET processed = processed + ?, updated_at = ? WHERE id = ?").bind(results.length, Date.now(), run.id),
	]);
}

faceRebuilds.post("/face-rebuilds/:id/advance", exclusiveBatch, async (c) => {
	const id = ID.parse(c.req.param("id"));
	const run = await getRun(c.env, id);
	if (!run) return c.json({ error: "not found" }, 404);
	if (run.status !== "preparing" && run.status !== "running") return c.json({ error: "face rebuild is not active" }, 409);
	const body = z.object({ batch: z.number().int().min(1).max(MAX_BATCH).optional() }).parse(await c.req.json().catch(() => ({})));
	if (run.status === "preparing") await prepareBatch(c.env, run);
	else await recognizeBatch(c.env, run, Math.min(body.batch ?? RECOGNIZE_BATCH, MAX_BATCH));
	return c.json({ run: runJson((await getRun(c.env, id))!) });
});

faceRebuilds.post("/face-rebuilds/:id/pause", async (c) => {
	const id = ID.parse(c.req.param("id"));
	const run = await getRun(c.env, id);
	if (!run) return c.json({ error: "not found" }, 404);
	if (run.status !== "preparing" && run.status !== "running") return c.json({ error: "face rebuild is not active" }, 409);
	await c.env.DB.prepare(
		"UPDATE face_rebuilds SET paused_from = status, status = 'paused', updated_at = ? WHERE id = ? AND status IN ('preparing', 'running')",
	).bind(Date.now(), id).run();
	return c.json({ run: runJson((await getRun(c.env, id))!) });
});

faceRebuilds.post("/face-rebuilds/:id/resume", exclusiveBatch, async (c) => {
	const id = ID.parse(c.req.param("id"));
	const run = await getRun(c.env, id);
	if (!run) return c.json({ error: "not found" }, 404);
	if (run.status !== "paused" || run.rollback_after !== null) return c.json({ error: "face rebuild is not paused" }, 409);
	const next = run.paused_from ?? "running";
	await c.env.DB.prepare("UPDATE face_rebuilds SET status = ?, paused_from = NULL, updated_at = ? WHERE id = ? AND rollback_after IS NULL").bind(next, Date.now(), id).run();
	// 暂停恰好发生在最后一批之后时，恢复直接进入完成状态。
	if (next === "running") {
		const left = await c.env.DB.prepare("SELECT COUNT(*) AS n FROM face_rebuild_faces WHERE run_id = ? AND processed = 0").bind(id).first<{ n: number }>();
		if (!left?.n) await c.env.DB.prepare("UPDATE face_rebuilds SET status = 'done', completed_at = ? WHERE id = ?").bind(Date.now(), id).run();
	}
	return c.json({ run: runJson((await getRun(c.env, id))!) });
});

/** 恢复本次运行重置过的每一张脸；运行后被手动修改的脸不覆盖。 */
faceRebuilds.post("/face-rebuilds/:id/rollback", exclusiveBatch, async (c) => {
	const id = ID.parse(c.req.param("id"));
	const run = await getRun(c.env, id);
	if (!run) return c.json({ error: "not found" }, 404);
	if (run.status === "reverted") return c.json({ error: "face rebuild is not active" }, 409);
	// Persist a keyset cursor and both counters in the same transaction as the
	// face changes. A second tab with the same cursor cannot apply a page twice.
	const db = c.env.DB;
	const after = run.rollback_after ?? "";
	const { results } = await db.prepare(
		"SELECT face_id FROM face_rebuild_faces WHERE run_id = ? AND face_id > ? ORDER BY face_id LIMIT ?",
	).bind(id, after, PREPARE_BATCH + 1).all<{ face_id: string }>();
	const count = Math.min(results.length, PREPARE_BATCH);
	const last = results[count - 1]?.face_id ?? after;
	const done = results.length <= PREPARE_BATCH;
	const now = Date.now();
	const [, progress] = await db.batch([
		db.prepare(
			`UPDATE faces AS f SET (person_id, assigned, state) = (
				SELECT previous_person_id, previous_assigned, previous_state FROM face_rebuild_faces
				WHERE run_id = ?1 AND face_id = f.id
			) WHERE f.id IN (
				SELECT face_id FROM face_rebuild_faces WHERE run_id = ?1 AND face_id > ?2 AND face_id <= ?3
				AND (previous_person_id IS NULL OR EXISTS (SELECT 1 FROM people WHERE id = previous_person_id))
			) AND f.assigned != ${ASSIGNED.manual}
			AND EXISTS (SELECT 1 FROM face_rebuilds WHERE id = ?1 AND rollback_after IS ?4 AND status != 'reverted')`,
		).bind(id, after, last, run.rollback_after),
		db.prepare(
			`UPDATE face_rebuilds SET restored = restored + changes(), skipped = skipped + ? - changes(),
			 rollback_after = ?, status = ?, paused_from = NULL, updated_at = ?, reverted_at = ?
			 WHERE id = ? AND rollback_after IS ? AND status != 'reverted' RETURNING restored, skipped`,
		).bind(count, last, done ? "reverted" : "paused", now, done ? now : null, id, run.rollback_after),
		...(done ? [db.prepare("DELETE FROM people WHERE name IS NULL AND NOT EXISTS (SELECT 1 FROM faces f WHERE f.person_id = people.id)")] : []),
	]);
	const counters = progress!.results[0];
	if (!counters) return c.json({ error: "rollback advanced elsewhere" }, 409);
	return c.json({ ...counters, done, total: run.total });
});
