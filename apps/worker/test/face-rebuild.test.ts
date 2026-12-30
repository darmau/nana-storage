import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { FACE_DIMS, FACE_MODEL_VER } from "@nana/shared";
import { faceRebuilds } from "../src/face-rebuild";
import { saveFaces } from "../src/people";
import type { FaceScan } from "../src/processor";
import { FakeIndex } from "./fake-index";

let index: FakeIndex;
const withIndex = () => ({ ...env, FACE_INDEX: index as unknown as VectorizeIndex }) as Env;
const aid = (n: number) => `REB${String(n).padStart(23, "0")}`;
const oneHot = (index: number) => Int8Array.from({ length: FACE_DIMS }, (_, i) => (i === index ? 127 : 0));
const toB64 = (v: Int8Array) => btoa(String.fromCharCode(...new Uint8Array(v.buffer)));
const SPRITE = toB64(new Int8Array([82, 73, 70, 70]));
const scan = (v: Int8Array): FaceScan => ({
	model: FACE_MODEL_VER,
	faces: [{ x: 0.4, y: 0.3, w: 0.1, h: 0.15, px: 120, score: 0.9, sharpness: 150, embedding: toB64(v) }],
	sprite: SPRITE,
});

async function seedAsset(n: number) {
	await env.DB.batch([
		env.DB.prepare(
			`INSERT INTO assets (id, kind, status, local_month, local_day, taken_at, width, height, created_at, updated_at)
			 VALUES (?, 'photo', 'ready', '2024-05', '2024-05-01', ?, 4000, 3000, ?, 0)`,
		).bind(aid(n), 1714500000000 + n, n),
		env.DB.prepare(
			"INSERT INTO asset_files (id, asset_id, role, r2_key, mime, size, sha256, created_at) VALUES (?, ?, 'original', ?, 'image/jpeg', 100, ?, 0)",
		).bind(`RF${n}`, aid(n), `o/${aid(n)}/RF${n}`, String(n).padStart(64, "0")),
	]);
}
async function call<T = any>(method: string, path: string, body?: unknown): Promise<{ status: number; json: T }> {
	const res = await faceRebuilds.request(path, {
		method,
		headers: { "Content-Type": "application/json" },
		body: body === undefined ? undefined : JSON.stringify(body),
	}, withIndex());
	return { status: res.status, json: (await res.json()) as T };
}
const faceRow = (id: string) => env.DB.prepare("SELECT id, person_id, assigned, state FROM faces WHERE id = ?").bind(id).first<{ id: string; person_id: string | null; assigned: number; state: number }>();

beforeEach(async () => {
	index = new FakeIndex();
	await env.DB.batch([
		env.DB.prepare("DELETE FROM face_rebuilds"),
		env.DB.prepare("DELETE FROM face_cleanups"),
		env.DB.prepare("DELETE FROM face_rejects"),
		env.DB.prepare("DELETE FROM faces"),
		env.DB.prepare("DELETE FROM face_scans"),
		env.DB.prepare("DELETE FROM people"),
		env.DB.prepare("DELETE FROM asset_files"),
		env.DB.prepare("DELETE FROM assets"),
	]);
});

describe("full face rebuild", () => {
	it("waits for another tab and skips deleted people when undoing", async () => {
		await seedAsset(1);
		await saveFaces(env, aid(1), scan(oneHot(1)), 0);
		const id = aid(2);
		await env.DB.batch([
			env.DB.prepare("INSERT INTO face_rebuilds(id,status,total,created_at,updated_at,busy_until) VALUES (?, 'running',1,0,0,?)")
				.bind(id, Date.now() + 10000),
			env.DB.prepare(`INSERT INTO face_rebuild_faces(run_id,face_id,previous_person_id,previous_assigned,previous_state,priority)
				SELECT ?, id, 'deleted', 1, 2, 1 FROM faces`).bind(id),
		]);
		const url = `/face-rebuilds/${id}/rollback`;
		expect((await call("POST", url)).status).toBe(409);
		await env.DB.prepare("UPDATE face_rebuilds SET busy_until = 1 WHERE id = ?").bind(id).run();
		expect((await call("POST", url)).json).toMatchObject({ done: true, skipped: 1, restored: 0 });
	});

	it("prepares prioritized snapshots, pauses, resumes, finishes and rolls back without overriding later manual edits", async () => {
		const people = [
			{ id: aid(100), name: "Favorite", favorite: 1, vector: 0, trusted: true },
			{ id: aid(101), name: "Named", favorite: 0, vector: 1, trusted: false },
			{ id: aid(102), name: null, favorite: 0, vector: 2, trusted: false },
			{ id: aid(103), name: "Anchored", favorite: 0, vector: 3, trusted: true },
		];
		const original = new Map<string, { person_id: string | null; assigned: number; state: number }>();
		const personFaces = new Map<string, string[]>();
		let asset = 0;
		for (const p of people) {
			await env.DB.prepare("INSERT INTO people (id, name, favorite, created_at, updated_at) VALUES (?, ?, ?, 0, 0)").bind(p.id, p.name, p.favorite).run();
			const ids: string[] = [];
			for (let i = 0; i < 4; i++) {
				asset++;
				await seedAsset(asset);
				const v = oneHot(p.vector);
				await saveFaces(env, aid(asset), scan(v), 0);
				const id = (await env.DB.prepare("SELECT id FROM faces WHERE asset_id = ?").bind(aid(asset)).first<{ id: string }>())!.id;
				ids.push(id);
				original.set(id, { person_id: p.id, assigned: 1, state: 2 });
				await index.upsert([{ id, values: Array.from(v) }]);
			}
			personFaces.set(p.id, ids);
			await env.DB.prepare("UPDATE faces SET person_id = ?, assigned = 1, state = 2 WHERE asset_id IN (?, ?, ?, ?)")
				.bind(p.id, aid(asset - 3), aid(asset - 2), aid(asset - 1), aid(asset)).run();
			if (p.trusted) {
				const trustedId = ids[0]!;
				await env.DB.batch([
					env.DB.prepare("UPDATE faces SET assigned = 2 WHERE id = ?").bind(trustedId),
					env.DB.prepare("INSERT INTO face_anchors (face_id, person_id, created_at) VALUES (?, ?, 0)").bind(trustedId, p.id),
				]);
				original.set(trustedId, { person_id: p.id, assigned: 2, state: 2 });
			}
		}
		// 原本未归类的一张脸也进入队列，但排在所有旧人物之后。
		asset++;
		await seedAsset(asset);
		await saveFaces(env, aid(asset), scan(oneHot(8)), 0);
		const unassigned = (await env.DB.prepare("SELECT id FROM faces WHERE asset_id = ?").bind(aid(asset)).first<{ id: string }>())!.id;
		await env.DB.prepare("UPDATE faces SET state = 2 WHERE id = ?").bind(unassigned).run();
		original.set(unassigned, { person_id: null, assigned: 0, state: 2 });

		const started = await call<any>("POST", "/face-rebuilds");
		expect(started.status).toBe(200);
		const runId = started.json.run.id as string;
		expect(started.json.run).toMatchObject({ status: "preparing", total: 0, processed: 0 });
		expect((await call("POST", "/face-rebuilds")).status).toBe(409); // 同时只能有一个活动任务
		expect(await env.DB.prepare("SELECT person_id, priority, person_count FROM face_rebuild_people WHERE run_id = ? ORDER BY priority, person_id").bind(runId).all()).toMatchObject({
			results: [
				{ person_id: people[0]!.id, priority: 1, person_count: 4 },
				{ person_id: people[1]!.id, priority: 2, person_count: 4 },
				{ person_id: people[3]!.id, priority: 2, person_count: 4 },
				{ person_id: people[2]!.id, priority: 3, person_count: 4 },
			],
		});
		// 无新标注的两个人物各留 3 张种子；有手动锚点的人物一张旧自动种子也不留。
		expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM face_rebuild_seeds WHERE run_id = ?").bind(runId).first()).toEqual({ n: 6 });

		let run = started.json.run;
		for (let i = 0; i < 20 && run.status === "preparing"; i++) {
			run = (await call<any>("POST", `/face-rebuilds/${runId}/advance`)).json.run;
		}
		// Favorite 3 + Named 1 + Unnamed 1 + Anchored 3 + 未归类 1。
		expect(run).toMatchObject({ status: "running", total: 9, processed: 0 });
		const total = (await env.DB.prepare("SELECT COUNT(*) AS n FROM face_rebuild_faces WHERE run_id = ?").bind(runId).first<{ n: number }>())!.n;
		expect(run.total).toBe(total);
		for (const p of people) {
			const ids = personFaces.get(p.id)!;
			if (p.trusted) expect((await faceRow(ids[0]!))!.person_id).toBe(p.id);
		}
		for (const id of personFaces.get(people[0]!.id)!.slice(1)) expect((await faceRow(id))!).toMatchObject({ person_id: null, assigned: 0, state: 0 });
		for (const id of personFaces.get(people[1]!.id)!.slice(0, 3)) expect((await faceRow(id))!.person_id).toBe(people[1]!.id);
		expect((await faceRow(personFaces.get(people[1]!.id)![3]!))!).toMatchObject({ person_id: null, assigned: 0 });

		run = (await call<any>("POST", `/face-rebuilds/${runId}/pause`)).json.run;
		expect(run).toMatchObject({ status: "paused", pausedFrom: "running" });
		expect((await call("POST", `/face-rebuilds/${runId}/advance`)).status).toBe(409);
		expect((await call<any>("POST", `/face-rebuilds/${runId}/resume`)).json.run.status).toBe("running");

		await call("POST", `/face-rebuilds/${runId}/advance`, { batch: 2 });
		const first = await env.DB.prepare("SELECT previous_person_id, COUNT(*) AS n FROM face_rebuild_faces WHERE run_id = ? AND processed = 1 GROUP BY previous_person_id").bind(runId).all();
		expect(first.results).toEqual([{ previous_person_id: people[0]!.id, n: 2 }]); // 收藏人物最先处理

		for (let i = 0; i < 10; i++) {
			run = (await call<any>("POST", `/face-rebuilds/${runId}/advance`, { batch: 3 })).json.run;
			if (run.status === "done") break;
		}
		expect(run).toMatchObject({ status: "done", total, processed: total });

		// 一张重建过的脸随后被手动改到别处，回滚必须保留这个更新的决定。
		const changedId = personFaces.get(people[0]!.id)![1]!;
		const other = aid(199);
		await env.DB.batch([
			env.DB.prepare("INSERT INTO people (id, name, created_at, updated_at) VALUES (?, 'Later', 0, 0)").bind(other),
			env.DB.prepare("UPDATE faces SET person_id = ?, assigned = 2, state = 2 WHERE id = ?").bind(other, changedId),
		]);
		const rolledBack = await call<any>("POST", `/face-rebuilds/${runId}/rollback`);
		expect(rolledBack.json).toMatchObject({ restored: total - 1, skipped: 1, total });
		expect((await faceRow(changedId))!).toMatchObject({ person_id: other, assigned: 2 });
		for (const [id, before] of original) {
			if (id === changedId) continue;
			expect(await faceRow(id)).toMatchObject(before);
		}
		expect((await call<any>("GET", "/face-rebuilds/active")).json.run).toBeNull();
	});

	it("uses an indexed cursor, resumes legacy snapshots without duplicates and rolls back more than 250 faces", async () => {
		const personId = aid(500);
		await env.DB.prepare("INSERT INTO people (id, name, favorite, created_at, updated_at) VALUES (?, 'Cursor', 0, 0, 0)").bind(personId).run();
		const total = 260;
		// 一张手动锚点避免保留三张自动种子；其余 260 张都进入准备队列。
		for (let start = 0; start <= total; start += 50) {
			const statements: D1PreparedStatement[] = [];
			for (let i = start; i < Math.min(start + 50, total + 1); i++) {
				const assetId = aid(1000 + i);
				const faceId = aid(2000 + i);
				statements.push(
					env.DB.prepare(
						`INSERT INTO assets (id, kind, status, local_month, local_day, taken_at, width, height, created_at, updated_at)
						 VALUES (?, 'photo', 'ready', '2024-05', '2024-05-01', ?, 4000, 3000, ?, 0)`,
					).bind(assetId, 1714500000000 + i, i),
					env.DB.prepare(
						`INSERT INTO faces (id, asset_id, idx, x, y, w, h, px, score, sharpness, embedding, person_id, assigned, state, masked, created_at)
						 VALUES (?, ?, 0, 0.4, 0.3, 0.1, 0.15, 120, 0.9, 150, x'00', ?, ?, 2, 0, 0)`,
					).bind(faceId, assetId, personId, i === 0 ? 2 : 1),
				);
			}
			await env.DB.batch(statements);
		}
		await env.DB.prepare("INSERT INTO face_anchors (face_id, person_id, created_at) VALUES (?, ?, 0)").bind(aid(2000), personId).run();
		const started = await call<any>("POST", "/face-rebuilds");
		const runId = started.json.run.id as string;

		// 记录接口实际执行的 SQL，直接验证它不会再从 assets_timeline 扫全库并临时排序。
		const seen: { sql: string; binds: unknown[] }[] = [];
		const prepare = env.DB.prepare.bind(env.DB);
		vi.spyOn(env.DB, "prepare").mockImplementation((sql: string) => {
			const stmt = prepare(sql);
			const entry = { sql, binds: [] as unknown[] };
			seen.push(entry);
			const bind = stmt.bind.bind(stmt);
			stmt.bind = (...values: unknown[]) => {
				entry.binds = values;
				return bind(...values);
			};
			return stmt;
		});
		let run;
		try {
			run = (await call<any>("POST", `/face-rebuilds/${runId}/advance`)).json.run;
		} finally {
			vi.restoreAllMocks();
		}
		expect(run).toMatchObject({ status: "preparing", total: 250 });
		const query = seen.find((s) => s.sql.includes("FROM faces f INDEXED BY faces_person_prepare"))!;
		const { results: plan } = await env.DB.prepare(`EXPLAIN QUERY PLAN ${query.sql}`).bind(...query.binds).all<{ detail: string }>();
		const detail = plan.map((r) => r.detail).join(" | ");
		expect(detail, detail).toMatch(/faces_person_prepare/);
		expect(detail, detail).not.toMatch(/assets_timeline|TEMP B-TREE/);

		// 模拟正在运行的旧版本任务：游标为空，但已有快照绝不能再次计数或写入。
		await env.DB.prepare("UPDATE face_rebuild_people SET prepared_after = NULL, prepared_done = 0 WHERE run_id = ?").bind(runId).run();
		run = (await call<any>("POST", `/face-rebuilds/${runId}/advance`)).json.run;
		expect(run).toMatchObject({ status: "preparing", total });
		for (let i = 0; i < 10 && run.status === "preparing"; i++) {
			run = (await call<any>("POST", `/face-rebuilds/${runId}/advance`)).json.run;
		}
		expect(run).toMatchObject({ status: "running", total, processed: 0 });
		expect(await env.DB.prepare("SELECT COUNT(*) AS n, COUNT(DISTINCT face_id) AS unique_n FROM face_rebuild_faces WHERE run_id = ?").bind(runId).first())
			.toEqual({ n: total, unique_n: total });
		expect(await env.DB.prepare("SELECT prepared_done FROM face_rebuild_people WHERE run_id = ? AND person_id = ?").bind(runId, personId).first())
			.toEqual({ prepared_done: 1 });
		expect((await faceRow(aid(2000)))!).toMatchObject({ person_id: personId, assigned: 2 });
		expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM faces WHERE person_id IS NULL").first()).toEqual({ n: total });

		const first = await call<any>("POST", `/face-rebuilds/${runId}/rollback`);
		expect(first.json).toMatchObject({ done: false, restored: 250 });
		const rolledBack = await call<any>("POST", `/face-rebuilds/${runId}/rollback`);
		expect(rolledBack.json).toMatchObject({ done: true, restored: total, skipped: 0, total });
		expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM faces WHERE person_id = ? AND assigned = 1 AND state = 2").bind(personId).first())
			.toEqual({ n: total });
		expect((await faceRow(aid(2000)))!).toMatchObject({ person_id: personId, assigned: 2 });
	});
});
