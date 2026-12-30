import { Hono } from "hono";
import { z } from "zod";
import { page, offsetOf, VISIBLE } from "./library";
import { ITEM_COLUMNS, toItem } from "./timeline";
import { ulid } from "./ulid";

export const gallery = new Hono<{ Bindings: Env }>();
const visible = VISIBLE + " AND a.archived = 0";
const id = z.string().regex(/^[0-9A-Z]{26}$/);
const name = z.string().trim().min(1).max(160);
const tree = `WITH RECURSIVE tree(id,expand) AS (
 SELECT folder_id,recursive FROM portrait_folders WHERE portrait_id=?
 UNION SELECT f.id,1 FROM folders f JOIN tree t ON f.parent_id=t.id WHERE t.expand=1
)`;

// Only fetch a small set of named faces for a fresh gallery, without counting the entire face index.
gallery.get("/suggestions", async (c) =>
	c.json(
		(
			await c.env.DB.prepare(
				`WITH candidates AS MATERIALIZED (
 SELECT id,name,cover_face_id FROM people WHERE hidden=0 AND name IS NOT NULL ORDER BY favorite DESC,updated_at DESC LIMIT 16)
 SELECT p.id,p.name,coalesce(
 (SELECT a.id||':'||a.derived_rev FROM faces f JOIN assets a ON a.id=f.asset_id WHERE f.id=p.cover_face_id AND f.person_id=p.id AND ${visible}),
 (SELECT a.id||':'||a.derived_rev FROM faces f INDEXED BY faces_person_cover CROSS JOIN assets a ON a.id=f.asset_id WHERE f.person_id=p.id AND ${visible} LIMIT 1)
 ) cover FROM candidates p`,
			).all()
		).results,
	),
);

gallery.get("/portraits", async (c) => {
	const rows = await c.env.DB.prepare(
		`WITH RECURSIVE branch(root,id) AS (
 SELECT folder_id,folder_id FROM portrait_folders WHERE recursive=1
 UNION SELECT b.root,child.id FROM branch b JOIN folders child ON child.parent_id=b.id
 )
 SELECT p.id,p.name,f.id AS folder,f.name AS label,x.recursive,
 (SELECT a.id||':'||a.derived_rev FROM assets a WHERE a.id=f.cover_asset_id AND ${visible}) AS cover,
 coalesce((SELECT a.id||':'||a.derived_rev FROM assets a INDEXED BY assets_folder_visible WHERE a.folder_id=f.id AND ${visible} ORDER BY a.taken_at DESC,a.id DESC LIMIT 1),
 (SELECT a.id||':'||a.derived_rev FROM branch b CROSS JOIN assets a INDEXED BY assets_folder_visible ON a.folder_id=b.id WHERE x.recursive=1 AND b.root=f.id AND ${visible} LIMIT 1)) AS sample
 FROM portraits p LEFT JOIN portrait_folders x ON x.portrait_id=p.id LEFT JOIN folders f ON f.id=x.folder_id ORDER BY p.name,f.name`,
	).all();
	return c.json(rows.results);
});

gallery.post("/portraits", async (c) => {
	const parsed = z
		.object({ portrait: id.optional(), name: name.optional(), folder: id, recursive: z.boolean(), remove: z.boolean().optional() })
		.safeParse(await c.req.json());
	if (!parsed.success) return c.json({ error: "invalid request" }, 400);
	const b = parsed.data,
		db = c.env.DB,
		key = b.portrait ?? ulid();
	if (!b.portrait && (!b.name || b.remove)) return c.json({ error: "invalid request" }, 400);
	const stmts = [];
	if (!b.portrait) stmts.push(db.prepare("INSERT INTO portraits VALUES (?,?)").bind(key, b.name));
	stmts.push(
		b.remove
			? db.prepare("DELETE FROM portrait_folders WHERE portrait_id=? AND folder_id=?").bind(key, b.folder)
			: db.prepare("INSERT OR REPLACE INTO portrait_folders VALUES (?,?,?)").bind(key, b.folder, +b.recursive),
	);
	if (b.remove)
		stmts.push(db.prepare("DELETE FROM portraits WHERE id=? AND NOT EXISTS (SELECT 1 FROM portrait_folders WHERE portrait_id=?)").bind(key, key));
	await db.batch(stmts);
	return c.json({ id: key });
});

gallery.get("/portraits/:id/assets", async (c) => {
	const filter = c.req.query("filter");
	const extra = filter === "videos" ? " AND a.kind='video'" : filter === "liked" ? " AND a.favorite=1" : "";
	return c.json(
		await page(
			c.env,
			`${tree} SELECT ${ITEM_COLUMNS} FROM assets a INDEXED BY assets_folder_visible
 WHERE a.folder_id IN (SELECT id FROM tree) AND ${visible}${extra} ORDER BY a.taken_at DESC,a.id DESC`,
			[c.req.param("id")],
			offsetOf(c.req.query("offset")),
		),
	);
});

gallery.get("/visits", async (c) =>
	c.json(
		(
			await c.env.DB.prepare(
				`SELECT v.path,v.label,v.pinned,v.position,v.visited,v.visits,a.id AS asset,a.derived_rev AS rev
 FROM gallery_visits v LEFT JOIN assets a ON a.id=v.asset_id AND ${visible}
 WHERE CASE
 WHEN v.path LIKE '/people/%' THEN EXISTS(SELECT 1 FROM people WHERE id=substr(v.path,9) AND hidden=0)
 WHEN v.path LIKE '/portraits/%' THEN EXISTS(SELECT 1 FROM portraits WHERE id=substr(v.path,12))
 WHEN v.path LIKE '/folders/%' THEN EXISTS(SELECT 1 FROM folders WHERE id=substr(v.path,10))
 WHEN v.path LIKE '/albums/%' THEN EXISTS(SELECT 1 FROM albums WHERE id=substr(v.path,9))
 ELSE 1 END
 ORDER BY pinned DESC,visited DESC LIMIT 120`,
			).all()
		).results,
	),
);

gallery.post("/visits", async (c) => {
	const r = z
		.object({
			path: z.string().regex(/^\/(?:(?:albums|folders|people|portraits)\/[0-9A-Z]{26}|favorites|recent)$/),
			label: z.string().min(1).max(512),
			asset: id.optional(),
			position: z.number().int().nonnegative().optional(),
			pinned: z.boolean().optional(),
		})
		.safeParse(await c.req.json());
	if (!r.success) return c.json({ error: "invalid request" }, 400);
	const b = r.data;
	await c.env.DB.prepare(
		`INSERT INTO gallery_visits(path,label,asset_id,visited,pinned,position) VALUES (?,?,?,?,?,?)
 ON CONFLICT(path) DO UPDATE SET label=excluded.label,asset_id=coalesce(excluded.asset_id,asset_id),
 position=coalesce(?,position),visited=excluded.visited,visits=visits+(visited<excluded.visited-1800000),pinned=coalesce(?,pinned)`,
	)
		.bind(
			b.path,
			b.label,
			b.asset ?? null,
			Date.now(),
			Number(b.pinned ?? false),
			b.position ?? 0,
			b.position ?? null,
			b.pinned === undefined ? null : +b.pinned,
		)
		.run();
	return c.json({ ok: true });
});

// Group only the latest window, so a large import never causes a full scan.
gallery.get("/recent", async (c) =>
	c.json(
		(
			await c.env.DB.prepare(
				`WITH uploads AS MATERIALIZED (
 SELECT a.id,a.folder_id,a.derived_rev,a.created_at FROM assets a INDEXED BY assets_recent_upload WHERE ${visible}
 ORDER BY a.created_at DESC,a.id DESC LIMIT 1000)
 SELECT u.folder_id folder,f.name label,u.id asset,u.derived_rev rev,u.created_at latest,u.earliest,u.total
 FROM (SELECT *,min(created_at) OVER (PARTITION BY folder_id) earliest,count(*) OVER (PARTITION BY folder_id) total,
 row_number() OVER (PARTITION BY folder_id ORDER BY created_at DESC,id DESC) seq FROM uploads) u
 LEFT JOIN folders f ON f.id=u.folder_id WHERE u.seq=1 ORDER BY latest DESC LIMIT 10`,
			).all()
		).results,
	),
);

gallery.get("/batch/assets", async (c) => {
	const since = Number(c.req.query("since")),
		until = Number(c.req.query("until"));
	if (!Number.isSafeInteger(since) || !Number.isSafeInteger(until)) return c.json({ error: "invalid range" }, 400);
	return c.json(
		await page(
			c.env,
			`SELECT ${ITEM_COLUMNS} FROM assets a WHERE ${visible} AND a.folder_id IS ? AND a.created_at BETWEEN ? AND ? ORDER BY a.created_at DESC,a.id DESC`,
			[c.req.query("folder") || null, since, until],
			offsetOf(c.req.query("offset")),
		),
	);
});

function gcd(a: number, b: number): number {
	while (b) [a, b] = [b, a % b];
	return a;
}
type Row = Parameters<typeof toItem>[0] & { folder_id: string | null };
// Sample by integer rowid probes. Seeded pages keep the sequence stable on viewer return.
gallery.get("/mix/assets", async (c) => {
	const db = c.env.DB,
		offset = offsetOf(c.req.query("offset"));
	const seed = Number(c.req.query("seed")) >>> 0;
	let state = seed;
	const rand = () => (state = (Math.imul(state, 1664525) + 1013904223) >>> 0) / 4294967296;
	const mode = c.req.query("mode");
	const columns = `${ITEM_COLUMNS},a.folder_id`;
	let rows: Row[] = [];
	let next: number | null = null;
	if (mode === "old") {
		// Pick a starting date within the older half of the upload history.
		const limits = await db
			.prepare(
				`SELECT
 (SELECT created_at FROM assets a INDEXED BY assets_recent_upload WHERE ${visible} ORDER BY created_at,id LIMIT 1) lo,
 (SELECT created_at FROM assets a INDEXED BY assets_recent_upload WHERE ${visible} ORDER BY created_at DESC,id DESC LIMIT 1) hi`,
			)
			.first<{ lo: number; hi: number }>();
		const date = limits ? Math.floor(limits.lo + (rand() * (limits.hi - limits.lo)) / 2) : 0;
		const older = await db
			.prepare(
				`SELECT ${columns} FROM assets a INDEXED BY assets_recent_upload WHERE ${visible} AND a.created_at>=? ORDER BY a.created_at,a.id LIMIT 97 OFFSET ?`,
			)
			.bind(date, offset)
			.all<Row>();
		rows = older.results.slice(0, 96);
		if (older.results.length > 96) next = offset + 96;
	} else {
		const max = (await db.prepare("SELECT max(rowid) n FROM assets").first<number>("n")) ?? 0;
		// A stride coprime to max traverses each rowid exactly once without sorting the collection.
		const start = Math.floor(rand() * max);
		let step = Math.floor(rand() * max) + 1;
		while (gcd(step, max) > 1) step++;
		let cursor = offset;
		for (let pass = 0; pass < 4 && cursor < max && rows.length < 32; pass++) {
			const probes = Array.from({ length: Math.min(94, max - cursor) }, (_, i) => 1 + ((start + (cursor + i) * step) % max));
			const part = await db
				.prepare(`SELECT ${columns} FROM assets a WHERE ${visible} AND a.rowid IN (${probes.map(() => "?")})`)
				.bind(...probes)
				.all<Row>();
			rows.push(...part.results);
			cursor += probes.length;
		}
		if (cursor < max && rows.length) next = cursor;
		if (!rows.length && !offset)
			rows = (
				await db
					.prepare(`SELECT ${columns} FROM assets a INDEXED BY assets_recent_upload WHERE ${visible} ORDER BY a.created_at DESC,a.id DESC LIMIT 96`)
					.all<Row>()
			).results;
	}
	state = (seed + offset * 104729) >>> 0;
	for (let i = rows.length - 1; i > 0; i--) {
		const j = Math.floor(rand() * (i + 1));
		[rows[i], rows[j]] = [rows[j]!, rows[i]!];
	}
	if (mode === "balanced") {
		const counts = new Map<string | null, number>();
		rows = rows
			.map((row) => {
				const n = counts.get(row.folder_id) ?? 0;
				counts.set(row.folder_id, n + 1);
				return { row, n };
			})
			.sort((a, b) => a.n - b.n)
			.map((x) => x.row);
	}
	return c.json({ items: rows.map(toItem), next, folders: rows.map((r) => r.folder_id) });
});
