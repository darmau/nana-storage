import { gallery } from "./gallery";
import { Hono } from "hono";
import { z } from "zod";
import { JOB_STALE_MS, type JobMessage, type PurgeMessage } from "@nana/shared";
import { authenticate } from "./auth";
import { compose } from "./compose";
import { compress } from "./compress";
import { device } from "./device";
import { conditionalGroups, dataEtag, etagMatches, noValidator, openSession } from "./dbcache";
import { downloads } from "./downloads";
import { files } from "./files";
import { faceRebuilds } from "./face-rebuild";
import { guardStub } from "./guard";
import { cancelJobs, handleJobMessage, requeueAfterDevice, requeuePending, retryFailed, RETRY_FAILED_MAX } from "./jobs";
import "./process"; // 注册 process / rotate / compress 任务
import { failedJobs, jobsOverview } from "./progress";
import { purgeTrash } from "./purge";
import { drainTrashPurge, PURGE_QUEUE } from "./trash-purge";
import { extensionPreflight, forbidden, isSafeMutation, withExtensionCors, withSecurityHeaders } from "./security";
import { topicTags } from "./topic-tags";
import { library } from "./library";
import { map } from "./map";
import { people, recognizePendingFaces } from "./people";
import { quality } from "./quality";
import { refreshStaleSmartSets, similar } from "./similar";
import { stats } from "./stats";
import { timeline } from "./timeline";
import { cleanupStaleUploads, uploads } from "./uploads";
import { instagram } from "./instagram";
import { imageImport } from "./imageImport";
import { livephoto } from "./livephoto";

export { Processor } from "./processor";
export { UsageGuard } from "./guard";

type AppEnv = { Bindings: Env; Variables: { email: string } };

const api = new Hono<AppEnv>().basePath("/api");

// 能走到这里的请求都已通过 authenticate()，身份只可能是 OWNER_EMAIL。
api.use(async (c, next) => {
	c.set("email", c.env.OWNER_EMAIL);
	await next();
});

// 列表接口的条件请求：数据没变就回 304，不重跑查询（见 src/dbcache.ts）
api.use(async (c, next) => {
	const groups = conditionalGroups(c.req.method, c.req.path);
	if (!groups) return next();
	const etag = await dataEtag(c.env, groups);
	if (etagMatches(c.req.header("if-none-match") ?? null, etag)) {
		return c.body(null, 304, { ETag: etag, "Cache-Control": "private, no-cache" });
	}
	await next();
	if (c.res.status === 200 && !noValidator(c.res)) c.res.headers.set("ETag", etag);
});

api.get("/me", (c) => c.json({ email: c.get("email") }));

/**
 * 前端的资料库同步（apps/web/src/library/sync.ts）：数据版本 + 是否还有排队 / 运行中的任务。
 * 这里用 data_version（迁移 0011，条目的任何变化都加一，包括上传和处理的中间状态，文件夹页的“未完成”要靠它刷新），
 * 不是列表 ETag 用的 cache_versions。
 * 只读 2 行（jobs 走 jobs_status 索引）。前端只在上传和处理期间有上限地调用，见 sync.ts。
 */
api.get("/sync", async (c) => {
	const row = await c.env.DB.prepare(
		`SELECT (SELECT v FROM data_version WHERE id = 1) AS v,
		        EXISTS (SELECT 1 FROM jobs WHERE status IN ('pending','running'))
		        OR EXISTS (SELECT 1 FROM trash_purge WHERE id = 1) AS busy`,
	).first<{ v: number | null; busy: number }>();
	return c.json({ v: row?.v ?? 0, busy: Boolean(row?.busy) });
});

api.route("/uploads", uploads);
api.route("/imports/instagram", instagram);
api.route("/imports/image", imageImport);
api.route("/a", files);
api.route("/timeline", timeline);
api.route("/downloads", downloads);
api.route("/map", map);
api.route("/stats", stats);
api.route("/device", device);
api.route("/compress", compress);
api.route("/quality", quality);
api.route("/compose", compose);
api.route("/live-photo", livephoto);
api.route("/", library);
api.route("/gallery", gallery);
api.route("/", similar);
api.route("/", people);
api.route("/", faceRebuilds);

api.get("/assets/:id", async (c) => {
	const id = c.req.param("id");
	// 查看器每打开一张都要读它（Live 视频的地址、信息面板），5 条查询放在一个 batch 里，一次往返。
	// 所在文件夹的路径（从根到直接所在的文件夹），信息面板显示。移动时禁止形成环，深度上限只是保险。
	const [assetRes, filesRes, activeRes, pathRes, topicsRes] = await c.env.DB.batch<Record<string, unknown>>([
		c.env.DB.prepare("SELECT * FROM assets WHERE id = ?").bind(id),
		c.env.DB.prepare("SELECT role, mime, size, original_name FROM asset_files WHERE asset_id = ? ORDER BY role").bind(id),
		c.env.DB.prepare("SELECT COUNT(*) AS n FROM jobs WHERE asset_id = ? AND status IN ('pending','running')").bind(id),
		c.env.DB.prepare(
			`WITH RECURSIVE up(id, parent_id, name, depth) AS (
				SELECT f.id, f.parent_id, f.name, 0 FROM folders f JOIN assets a ON a.folder_id = f.id WHERE a.id = ?
				UNION ALL
				SELECT f.id, f.parent_id, f.name, up.depth + 1 FROM folders f JOIN up ON f.id = up.parent_id WHERE up.depth < 64
			) SELECT id, name FROM up ORDER BY depth DESC`,
		).bind(id),
		c.env.DB.prepare(topicTags("asset")).bind(id, id),
	]);
	const asset = assetRes!.results[0];
	if (!asset) return c.json({ error: "not found" }, 404);
	const { tags_json, ...detail } = asset;
	return c.json({
		...detail,
		topicTags: topicsRes!.results,
		tags: JSON.parse(String(tags_json ?? "[]")),
		files: filesRes!.results,
		jobs_active: (activeRes!.results[0]?.n as number | undefined) ?? 0,
		folder_path: pathRes!.results,
	});
});

api.get("/usage", async (c) => c.json(await guardStub(c.env).status()));

// ---- 任务
api.get("/jobs/failed", async (c) => c.json(await failedJobs(c.env)));
api.get("/jobs/active", async (c) => c.json(await jobsOverview(c.env)));
/** 手动补发：卡住的（running 超过 JOB_STALE_MS）优先，然后是消息丢了的 pending 任务，每次最多 RESUME_BATCH 个，连点会轮到下一批。只由用户点击触发。 */
api.post("/jobs/requeue", async (c) => {
	return c.json({ requeued: await requeuePending(c.env) });
});
const RetryBody = z.object({ ids: z.array(z.string().max(64)).min(1).max(RETRY_FAILED_MAX) });
api.post("/jobs/retry", async (c) => {
	const { ids } = RetryBody.parse(await c.req.json());
	return c.json({ retried: await retryFailed(c.env, ids) });
});
/** 手动停止排队中的任务（记成 failed，可以再重试）。 */
api.post("/jobs/cancel", async (c) => {
	const { ids } = RetryBody.parse(await c.req.json());
	return c.json({ cancelled: await cancelJobs(c.env, ids) });
});

api.onError((err, c) => {
	if (err instanceof z.ZodError) return c.json({ error: "bad request", issues: err.issues }, 400);
	console.error(JSON.stringify({ event: "api_error", path: new URL(c.req.url).pathname, error: String(err) }));
	return c.json({ error: "internal error" }, 500);
});
api.notFound((c) => c.json({ error: "not found" }, 404));

/**
 * Vite 打包出来的 /assets/*-<hash>.* 内容不会变，允许浏览器长期缓存（仍然是 private，不进 CDN）。
 * 否则每次打开应用都要为每个 JS / CSS 文件发一次重新验证请求（每次都过 Worker 和鉴权）。
 * 不存在的路径会被 SPA 回退成 index.html，所以只认真正的脚本 / 样式类型，index.html 自己仍然每次验证。
 */
const HASHED_ASSET = /^\/assets\/[\w.-]+-[\w-]{8}\.(?:js|mjs|css)$/;
function cacheHashedAsset(pathname: string, res: Response): { res: Response; hashed: boolean } {
	const type = res.headers.get("Content-Type") ?? "";
	if (res.status !== 200 || !HASHED_ASSET.test(pathname) || !/javascript|css/.test(type)) return { res, hashed: false };
	const out = new Response(res.body, res);
	out.headers.set("Cache-Control", "private, max-age=31536000, immutable");
	return { res: out, hashed: true };
}


export default {
	async fetch(request, env, ctx): Promise<Response> {
		const url = new URL(request.url);
		// 浏览器的 CORS 预检不带凭据；这里只协商固定扩展来源，不返回任何资源。
		if (request.method === "OPTIONS" && url.pathname.startsWith("/api/")) return extensionPreflight(request);
		const email = await authenticate(request, env, ctx);
		if (!email) return withExtensionCors(forbidden(), request);

		if (url.pathname.startsWith("/api/")) {
			if (!isSafeMutation(request, env.APP_ORIGIN)) return withExtensionCors(forbidden(), request);
			const isFile = url.pathname.startsWith("/api/a/");
			const limiter = request.method === "GET" && isFile ? env.FILE_LIMITER : env.API_LIMITER;
			const { success } = await limiter.limit({ key: "owner" });
			if (!success) return withExtensionCors(withSecurityHeaders(new Response("Too Many Requests", { status: 429 })), request);
			// 这个请求里的 D1 读写都走同一个会话（可以读就近的副本，见 src/dbcache.ts）。
			// 会话只实现了 prepare / batch，API 代码里也只用这两个。
			const session = openSession(env.DB, request);
			const scoped: Env = { ...env, DB: session as unknown as D1Database };
			// 照片字节（/api/a/*）不加 Vary: Cookie：见 withSecurityHeaders
			const res = withSecurityHeaders(await api.fetch(request, scoped, ctx), { varyCookie: !isFile });
			const bookmark = session.getBookmark();
			if (bookmark) res.headers.set("X-D1-Bookmark", bookmark);
			return withExtensionCors(res, request);
		}

		// SPA 静态资源（已鉴权）。
		const asset = cacheHashedAsset(url.pathname, await env.ASSETS.fetch(request));
		return withSecurityHeaders(asset.res, { varyCookie: !asset.hashed });
	},

	async queue(batch, env): Promise<void> {
		// 清空回收站走独立的 nana-purge 队列（max_concurrency = 1，串行），不需要容器槽位。
		if (batch.queue === PURGE_QUEUE) {
			for (const msg of batch.messages) {
				try {
					await drainTrashPurge(env, (msg.body as PurgeMessage).run);
					msg.ack();
				} catch (e) {
					await env.DB.prepare("UPDATE trash_purge SET failures = failures + 1 WHERE started_at = ?")
						.bind((msg.body as PurgeMessage).run ?? null).run().catch(() => {});
					console.error(JSON.stringify({ event: "trash_purge_failed", error: String(e).slice(0, 300) }));
					msg.retry();
				}
			}
			return;
		}
		const startedAt = Date.now();
		for (const msg of batch.messages) {
			if (!("jobId" in msg.body)) {
				msg.ack();
				continue;
			}
			const outcome = await handleJobMessage(msg.body, env, { startedAt });
			if (outcome === "retry") msg.retry({ delaySeconds: 300 });
			// 等不到容器槽位：过一会儿再来，不算任务的尝试次数（但算队列的 max_retries）。
			else if (outcome === "building") msg.retry({ delaySeconds: 10 });
			else if (outcome === "busy") msg.retry({ delaySeconds: 60 });
			// 任务正在运行：过 JOB_STALE_MS 再看，卡住了就重新认领（上一个消费者可能被中途杀掉了）
			else if (outcome === "recheck") msg.retry({ delaySeconds: JOB_STALE_MS / 1000 + 60 });
			else msg.ack();
		}
	},

	async scheduled(controller, env, ctx): Promise<void> {
		// 每小时：自动更新标记有变化的主题（每次最多 SMART_SET_CRON_BATCH 个）、识别推迟的人脸（每次最多 FACE_CRON_BATCH 张）、
		// 设备端消失后补发它接管期间被 ack 掉的任务（每次最多 RESUME_BATCH 个）
		if (controller.cron === "7 * * * *")
			ctx.waitUntil(settleAll("hourly", [refreshStaleSmartSets(env), recognizePendingFaces(env), requeueAfterDevice(env)]));
		else if (controller.cron === "17 3 * * *") {
			// 每天：清理回收站、中断的上传。两件事互不依赖：一件出错（比如 R2 暂时不可用）不能让另一件也跟着停掉。
			ctx.waitUntil(settleAll("daily", [purgeTrash(env), cleanupStaleUploads(env)]));
		}
	},
} satisfies ExportedHandler<Env, JobMessage | PurgeMessage>;

/** Cron 的几件事各自独立：等全部结束，出错的只记日志（下一次 Cron 照常再来）。 */
async function settleAll(cron: string, tasks: Promise<unknown>[]): Promise<void> {
	for (const r of await Promise.allSettled(tasks)) {
		if (r.status === "rejected") console.error(JSON.stringify({ event: "cron_failed", cron, error: String(r.reason).slice(0, 300) }));
	}
}
