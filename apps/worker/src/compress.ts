import { Hono } from "hono";
import { z } from "zod";
import { COMPRESS_BATCH_MAX, COMPRESS_HARD_SKIPS, COMPRESS_MAX_EDGE, COMPRESS_MIN_BYTES, COMPRESS_SKIP_REASONS } from "@nana/shared";
import { guardStub } from "./guard";
import { createJobs, type RunningJob } from "./jobs";
import { originalPrefix } from "./keys";
import { page, offsetOf, VISIBLE } from "./library";
import type { GetProcessor } from "./process";
import { processorStub } from "./processor";
import { ITEM_COLUMNS } from "./timeline";

/**
 * 原图压缩：JPEG / PNG / 已处理过的 WebP 按 COMPRESS_QUALITY 统一转成 WebP，保留透明通道和 EXIF / XMP / ICC 等元数据。
 * 一律替换原图，不因为节省不足而跳过（apps/processor/lib.mjs 的 compressTask）。
 *
 * 流程：用户在文件夹里选中照片 → POST /api/compress 给每张建一个 compress 任务 → 消费者（或设备端）运行 compressAsset：
 *  1. 容器读原图、重新编码、校验（完整解码、尺寸、关键元数据、缩小后逐像素比对），压缩后的写到一个新 key，原图不动；
 *  2. 一条 UPDATE 把原件那一行换成新文件（r2_key / mime / original_name / size / sha256 / crc32），同时记下压缩前的 sha256 和大小；
 *     条件是这一行还是任务开始时读到的那个文件，期间被换过就丢弃结果；
 *  3. 删掉旧的 R2 对象。
 * 带附图（HDR 增益图、景深图、动态照片的视频）、动态 PNG / WebP、不是普通 JPEG / PNG 的，原图不动，
 * 记成 compress_state = 2 和原因（compress_skip），不再出现在候选里，在“不压缩”列表里按原因列出。
 *
 * 缩小分辨率：请求时可以指定任意长边上限（1–COMPRESS_MAX_EDGE，记在 compress_edge 上，任务运行时读），只有超过上限才缩小。
 * 迁移前已排队的任务仍保留旧 compress_target，总像素档只在读取时换算成长边，保证迁移先于部署时旧代码不受影响。
 * 已压缩的、旧版因不值得压缩而跳过的、超过 WebP 尺寸上限的，只要现在超过上限都能再处理（downscalable）；
 * 缩小之后不再超过同一上限。缩小时 assets.width / height 跟着改，preview_target 不超过新的长边。
 *
 * 缩略图、预览、指纹、人脸都不变（像素基本一样），不重新处理。
 * 压缩前的 sha256 留在 source_sha256 上：重新上传同一个原始文件仍然算重复（uploads.ts）。
 *
 * 成本：每张 1 次容器调用（一般 3–20 秒，硬超时 COMPRESS_TIMEOUT_MS），只由用户点击触发，每次最多 COMPRESS_BATCH_MAX 张；
 * 照常经过 UsageGuard（月度费用上限、同一条目的循环熔断）和 MAX_JOB_ATTEMPTS。设备端接管时由设备处理，不花容器费用。
 */

type Bindings = { Bindings: Env };
export const compress = new Hono<Bindings>();

/**
 * 压缩后的文件的 key：每次尝试一个新 key（设备端在认领时就拿到它，所以要能从任务本身算出来）。
 * 普通照片的原件走 oa/ 前缀，Live Photo 的原件留在 o/（见 keys.ts）。
 */
export const compressedKey = (job: Pick<RunningJob, "id" | "asset_id" | "attempts">, kind: string) =>
	`${originalPrefix(kind)}/${job.asset_id}/c-${job.id}-${job.attempts}`;

/** 不能安全压缩（compressTask 的 skipped；not-smaller 只用于旧版历史记录）。 */
const SKIPPED = 2;
const COMPRESSED = 1;

/** 可见的照片 / Live Photo 原件。参数：无。 */
const BASE = `${VISIBLE} AND a.kind != 'video' AND f.role = 'original'`;
/** 能首次处理的格式：JPEG / PNG 统一转 WebP。 */
const SOURCE = `${BASE} AND f.mime IN ('image/jpeg', 'image/png')`;
/** 处理过的 WebP 选了更小的长边时可以再次处理。 */
const RESIZABLE = `${BASE} AND f.mime IN ('image/jpeg', 'image/png', 'image/webp')`;
/** 候选：没处理过的（和部分索引 asset_files_compress 的条件一致）。参数：无。 */
const UNPROCESSED = `${SOURCE} AND f.compress_state IS NULL`;
const HARD = COMPRESS_HARD_SKIPS.map((r) => `'${r}'`).join(", ");
/** 新任务读 compress_edge；迁移前已排队的任务把旧总像素档按 4:3 换算成长边，旧代码仍可继续读 compress_target。 */
const STORED_TARGET = `COALESCE(f.compress_edge, CASE f.compress_target WHEN 24000000 THEN 5657 WHEN 16000000 THEN 4619 WHEN 12000000 THEN 4000 ELSE 0 END)`;
/** 处理过、但选了长边上限 target（SQL 表达式）且超过它的。旧版的“不值得压缩”也能再次处理。 */
const downscalable = (target: string) =>
	`(${target} > 0 AND f.compress_state IS NOT NULL AND COALESCE(f.compress_skip, '') NOT IN (${HARD}) AND MAX(a.width, a.height) > ${target})`;
/** 没处理过的 JPEG / PNG，以及按请求时记下的长边上限还能缩小的 JPEG / PNG / WebP。 */
const ELIGIBLE = `((${SOURCE} AND f.compress_state IS NULL) OR (${RESIZABLE} AND ${downscalable(STORED_TARGET)}))`;

/** 所有支持的输入都输出 WebP。旧版设备端不返回 out.mime 时也按 WebP 校验。 */
export const compressedMime = () => "image/webp" as const;

class CompressError extends Error {
	constructor(
		message: string,
		readonly containerSeconds: number,
		readonly permanent = false,
	) {
		super(message);
	}
}

interface OriginalRow {
	file_id: string;
	/** 条目类型（photo / live）：决定压缩输出的 key 前缀 */
	kind: string;
	r2_key: string;
	mime: string;
	original_name: string | null;
	size: number;
	sha256: string | null;
	/** 本次任务实际使用的长边上限（新字段优先，旧任务换算；0 不缩小） */
	max_edge: number;
	/** assets 里显示方向的长边（容器没返回尺寸时用它判断该不该缩小） */
	long_edge: number | null;
}

/** 这个条目现在能不能压缩；能的话返回原件那一行。设备端的计划（device.ts）也用它。 */
export async function compressible(env: Env, assetId: string): Promise<OriginalRow | null> {
	return env.DB.prepare(
		`SELECT f.id AS file_id, a.kind, f.r2_key, f.mime, f.original_name, f.size, f.sha256, ${STORED_TARGET} AS max_edge, MAX(a.width, a.height) AS long_edge
		 FROM assets a JOIN asset_files f ON f.asset_id = a.id WHERE a.id = ? AND ${ELIGIBLE}`,
	)
		.bind(assetId)
		.first<OriginalRow>();
}

/** compress 任务（见文件头）。getProcessor 可以替换：测试用假的，设备端用设备算好的结果。 */
export async function compressAsset(
	job: RunningJob,
	env: Env,
	getProcessor: GetProcessor = processorStub,
): Promise<{ containerSeconds: number }> {
	const file = await compressible(env, job.asset_id);
	if (!file) return { containerSeconds: 0 };
	const outputKey = compressedKey(job, file.kind);
	const target = file.max_edge;
	const r = await getProcessor(env, job.slot).compress(file.r2_key, outputKey, target);
	const seconds = r.containerSeconds;
	// 新 key 只有这个任务会写；没换上去就删掉（不存在也不报错）
	const fail = async (message: string, permanent = false): Promise<never> => {
		await env.PHOTOS.delete(outputKey).catch(() => {});
		throw new CompressError(message, seconds, permanent);
	};
	if (!r.ok || !r.value) return fail(`compress: ${r.error}`);
	const c = r.value;
	if (c.sha256 !== file.sha256 || c.size !== file.size) return fail("integrity check failed (sha256/size mismatch)", true);

	if (!c.out) {
		// 已压缩过的再次处理仍然算已压缩；不能安全处理的记成跳过
		const reason = (COMPRESS_SKIP_REASONS as readonly (string | null)[]).includes(c.skipped) ? c.skipped : null;
		await env.DB.prepare(
			"UPDATE asset_files SET compress_state = CASE WHEN compress_state = ? THEN ? ELSE ? END, compress_skip = ? WHERE id = ? AND r2_key = ?",
		)
			.bind(COMPRESSED, COMPRESSED, SKIPPED, reason, file.file_id, file.r2_key)
			.run();
		await env.PHOTOS.delete(outputKey).catch(() => {});
		console.log(JSON.stringify({ event: "compress_skipped", assetId: job.asset_id, reason: c.skipped }));
		return { containerSeconds: seconds };
	}

	const mime = compressedMime();
	if ((c.out.mime ?? mime) !== mime) return fail("compress output format mismatch (update the device)", true);

	// 该缩小的必须缩到长边上限以内；没要求缩小的都不能变，也不能把小图放大。
	const inW = c.width ?? null;
	const inH = c.height ?? null;
	const outW = c.out.width ?? inW;
	const outH = c.out.height ?? inH;
	const inEdge = inW !== null && inH !== null ? Math.max(inW, inH) : (file.long_edge ?? 0);
	const wantResize = target > 0 && inEdge > target;
	if (wantResize && !(outW && outH && Math.max(outW, outH) <= target)) return fail("compress ignored the resolution limit (update the device)");
	const resized = inW !== null && inH !== null && outW !== null && outH !== null && (outW !== inW || outH !== inH);
	if (resized && !wantResize) return fail("compress changed the image size", true);
	const originalName = file.original_name ? `${file.original_name.replace(/\.(?:jpe?g|png|webp)$/i, "")}.webp` : file.original_name;

	// SQLite 的 UPDATE 里右边的列都是修改之前的值：source_sha256 / source_size 记的是最早那份原图的（压缩过再缩小时不覆盖）
	const swap = [
		env.DB.prepare(
			`UPDATE asset_files SET r2_key = ?, size = ?, sha256 = ?, crc32 = ?, mime = ?, original_name = ?,
				source_sha256 = COALESCE(source_sha256, sha256), source_size = COALESCE(source_size, size), compress_state = ?, compress_skip = NULL
			 WHERE id = ? AND r2_key = ? AND sha256 = ? RETURNING id`,
		).bind(outputKey, c.out.size, c.out.sha256, c.out.crc32, mime, originalName, COMPRESSED, file.file_id, file.r2_key, file.sha256),
	];
	if (resized) {
		// assets.width / height 是显示方向的（可能和文件里存的方向对调），按对应关系换；对不上的（没有 EXIF 尺寸时用的预览尺寸）不动。
		// 同一个 batch 里，只有原件确实换成了新文件才改
		swap.push(
			env.DB.prepare(
				`UPDATE assets SET
					width = CASE WHEN width = ?1 AND height = ?2 THEN ?3 WHEN width = ?2 AND height = ?1 THEN ?4 ELSE width END,
					height = CASE WHEN width = ?1 AND height = ?2 THEN ?4 WHEN width = ?2 AND height = ?1 THEN ?3 ELSE height END,
					preview_target = CASE WHEN preview_target > ?5 THEN ?5 ELSE preview_target END
				 WHERE id = ?6 AND EXISTS (SELECT 1 FROM asset_files WHERE id = ?7 AND r2_key = ?8)`,
			).bind(inW, inH, outW, outH, Math.max(outW!, outH!), job.asset_id, file.file_id, outputKey),
		);
	}
	let updated: { id: string } | undefined;
	try {
		const [res] = await env.DB.batch<{ id: string }>(swap);
		updated = res?.results[0];
	} catch (e) {
		// 压缩后的字节恰好和另一张原图完全一样（去重的唯一索引）：不换
		return fail(`compress: ${String(e).slice(0, 300)}`, true);
	}
	if (!updated) {
		// 期间原件被换过（另一个压缩任务、删除）：这次的结果作废
		await env.PHOTOS.delete(outputKey).catch(() => {});
		return { containerSeconds: seconds };
	}
	try {
		await env.PHOTOS.delete(file.r2_key);
	} catch (e) {
		// 已经没有记录引用旧文件了，只是多占一点空间；日志里留下 key，必要时手动清理
		console.warn(JSON.stringify({ event: "compress_orphan", assetId: job.asset_id, key: file.r2_key, error: String(e).slice(0, 300) }));
	}
	console.log(JSON.stringify({ event: "compress_done", assetId: job.asset_id, before: file.size, after: c.out.size, resized }));
	return { containerSeconds: seconds };
}

// ---------------------------------------------------------------- 接口

const ID = z.string().regex(/^[0-9A-Z]{26}$/);

/** 下限：至少 COMPRESS_MIN_BYTES，不给或不合法时也用它。 */
const minOf = (v: string | undefined) => {
	const n = Number(v);
	return Number.isFinite(n) && n > COMPRESS_MIN_BYTES ? Math.floor(n) : COMPRESS_MIN_BYTES;
};

/** 排队中 / 正在压缩的不算候选（列表和计数一致）。 */
const NOT_QUEUED = "NOT EXISTS (SELECT 1 FROM jobs j WHERE j.asset_id = a.id AND j.kind = 'compress' AND j.status IN ('pending', 'running'))";

/**
 * 候选：没处理过的 JPEG / PNG 原图，按原图大小倒序（asset_files_compress，读到下限就停），排队中 / 正在压缩的不列。
 * 返回列表视图的格式（{ items, details, paths, next }），details 里的大小是原图本身的（不含 RAW、Live Photo 的视频）。
 * 结果取决于 jobs 表，不进 ETag 名单。
 */
const CANDIDATES = `SELECT ${ITEM_COLUMNS}, a.file_name, f.size AS file_size, a.taken_at, a.tz_offset_min, a.created_at, a.folder_id
	FROM asset_files f INDEXED BY asset_files_compress CROSS JOIN assets a ON a.id = f.asset_id
	WHERE ${UNPROCESSED} AND f.size >= ? AND ${NOT_QUEUED}
	ORDER BY f.size DESC, f.id`;

compress.get("/candidates", async (c) =>
	c.json(await page(c.env, CANDIDATES, [minOf(c.req.query("min"))], offsetOf(c.req.query("offset")), { details: true, paths: true })),
);

/**
 * 处理过的原图：state=compressed 已压缩（包括 PNG 转出的 WebP），state=skipped 不压缩（可按原因筛选）。
 * 按原图大小倒序（asset_files_compress_done），排队中的不列；格式和候选一样。超过新的长边上限时可以再次缩小。
 */
compress.get("/done", async (c) => {
	const state = c.req.query("state") === "compressed" ? COMPRESSED : SKIPPED;
	const reason = c.req.query("reason");
	let filter = "";
	const params: unknown[] = [];
	if (state === SKIPPED && reason === "unknown") filter = "AND f.compress_skip IS NULL";
	else if (state === SKIPPED && (COMPRESS_SKIP_REASONS as readonly string[]).includes(reason ?? "")) {
		filter = "AND f.compress_skip = ?";
		params.push(reason);
	}
	const sql = `SELECT ${ITEM_COLUMNS}, a.file_name, f.size AS file_size, a.taken_at, a.tz_offset_min, a.created_at, a.folder_id
		FROM asset_files f INDEXED BY asset_files_compress_done CROSS JOIN assets a ON a.id = f.asset_id
		WHERE f.compress_state = ${state} ${filter} AND ${BASE} AND ${NOT_QUEUED}
		ORDER BY f.size DESC, f.id`;
	return c.json(await page(c.env, sql, params, offsetOf(c.req.query("offset")), { details: true, paths: true }));
});

/**
 * 页头的数字：下限以上的候选张数和总大小（和列表一样不含排队中的）、已压缩的张数和省下的空间、不压缩的张数、排队 / 失败的任务数。
 * 只在打开页面、改下限和操作之后请求。候选按索引读到下限为止，已压缩的只扫处理过的行。
 */
compress.get("/summary", async (c) => {
	const env = c.env;
	const [candidates, done, jobs, reasons] = await env.DB.batch<Record<string, number | string | null>>([
		env.DB.prepare(
			`SELECT COUNT(*) AS n, COALESCE(SUM(f.size), 0) AS bytes
			 FROM asset_files f INDEXED BY asset_files_compress CROSS JOIN assets a ON a.id = f.asset_id
			 WHERE ${UNPROCESSED} AND f.size >= ? AND ${NOT_QUEUED}`,
		).bind(minOf(c.req.query("min"))),
		env.DB.prepare(
			`SELECT COALESCE(SUM(compress_state = 1), 0) AS compressed, COALESCE(SUM(compress_state = 2), 0) AS skipped,
				COALESCE(SUM(CASE WHEN compress_state = 1 THEN source_size END), 0) AS before,
				COALESCE(SUM(CASE WHEN compress_state = 1 THEN size END), 0) AS after
			 FROM asset_files INDEXED BY asset_files_compressed WHERE compress_state IS NOT NULL`,
		),
		env.DB.prepare(
			`SELECT COALESCE(SUM(status IN ('pending', 'running')), 0) AS queued, COALESCE(SUM(status = 'failed'), 0) AS failed
			 FROM jobs WHERE kind = 'compress' AND status IN ('pending', 'running', 'failed')`,
		),
		// “不压缩”列表的原因筛选：和列表同样的条件（可见、没在排队），按原因计数
		env.DB.prepare(
			`SELECT COALESCE(f.compress_skip, 'unknown') AS reason, COUNT(*) AS n
			 FROM asset_files f INDEXED BY asset_files_compress_done CROSS JOIN assets a ON a.id = f.asset_id
			 WHERE f.compress_state = ${SKIPPED} AND ${SOURCE} AND ${NOT_QUEUED}
			 GROUP BY 1`,
		),
	]);
	const [cand, d, j] = [candidates!.results[0]!, done!.results[0]!, jobs!.results[0]!] as Record<string, number | null>[];
	return c.json({
		candidates: { count: cand!.n ?? 0, bytes: cand!.bytes ?? 0 },
		compressed: { count: d!.compressed ?? 0, before: d!.before ?? 0, after: d!.after ?? 0 },
		skipped: d!.skipped ?? 0,
		reasons: Object.fromEntries(reasons!.results.map((r) => [r.reason as string, r.n as number])),
		queued: j!.queued ?? 0,
		failed: j!.failed ?? 0,
	});
});

/** 长边上限：0 保持原始分辨率，或者任意 1–16383 的整数。会拼进 SQL，所以必须严格校验。 */
const TARGET = z.number().int().min(0).max(COMPRESS_MAX_EDGE);

/**
 * 压缩选中的照片：给没处理过的 JPEG / PNG，以及选了长边上限后还能缩小的 JPEG / PNG / WebP 建任务（其余算 skipped）。
 * 没有排队 / 运行中任务才能建；熔断时拒绝。只由用户点击触发，每次最多 COMPRESS_BATCH_MAX 张。
 */
compress.post("/", async (c) => {
	const env = c.env;
	const { ids, maxEdge } = z
		.object({ ids: z.array(ID).min(1).max(COMPRESS_BATCH_MAX), maxEdge: TARGET.default(0) })
		.parse(await c.req.json());
	const unique = [...new Set(ids)];
	if (await guardStub(env).isTripped()) return c.json({ error: "guard tripped" }, 503);
	const eligible: string[] = [];
	for (let i = 0; i < unique.length; i += 80) {
		const chunk = unique.slice(i, i + 80);
		const { results } = await env.DB.prepare(
			`SELECT a.id FROM assets a JOIN asset_files f ON f.asset_id = a.id
			 WHERE a.id IN (${chunk.map(() => "?").join(",")})
			   AND ((${SOURCE} AND f.compress_state IS NULL) OR (${RESIZABLE} AND ${downscalable(String(maxEdge))}))
			   AND NOT EXISTS (SELECT 1 FROM jobs j WHERE j.asset_id = a.id AND j.status IN ('pending', 'running'))`,
		)
			.bind(...chunk)
			.all<{ id: string }>();
		eligible.push(...results.map((r) => r.id));
	}
	// 先记下上限再建任务：任务（包括之后的重试）运行时读它
	for (let i = 0; i < eligible.length; i += 80) {
		const chunk = eligible.slice(i, i + 80);
		await env.DB.prepare(`UPDATE asset_files SET compress_edge = ? WHERE role = 'original' AND asset_id IN (${chunk.map(() => "?").join(",")})`)
			.bind(maxEdge, ...chunk)
			.run();
	}
	const queued = eligible.length ? await createJobs(env, eligible, "compress") : 0;
	return c.json({ queued, skipped: unique.length - queued });
});
