# nana-storage

自托管的私人相册（类似 Google Photos），全部跑在 Cloudflare 上。单用户。

两条最高优先级的约束，任何改动都不能违反：

1. **安全**：除了 `OWNER_EMAIL` 本人，任何人都不能以任何方式拿到图片。
2. **成本**：不可能出现预期外的账单（死循环、重试风暴、容器不休眠）。

## 结构

- `apps/worker/`：唯一的 Worker。Hono API、静态资源、队列消费者、Cron、Durable Objects（`Processor` 挂载容器，`UsageGuard` 负责记账和熔断）。配置在 `wrangler.jsonc`，D1 迁移在 `migrations/`。
- `apps/processor/`：容器镜像，提供 `GET /health` 和 `POST /tasks/{name}`。处理代码在 `lib.mjs`，`server.mjs` 只是 HTTP 外壳。
- `apps/device/`：设备端处理，在主人自己的电脑上（Docker）代替容器处理，见下面“设备端处理”。不在 pnpm 工作区里。
- `apps/web/`：React SPA。
- `packages/shared/`：共享类型，以及**所有成本上限常量**（`limits.ts`）。

## 安全规则

- 每个请求（包括静态资源）都先经过 `authenticate()`（`src/auth.ts`）。不允许加入任何跳过鉴权的开关、环境变量或调试路由。
- `workers_dev` 和 `preview_urls` 必须保持 `false`。R2 不开公开访问、不发预签名 URL，所有字节都由 Worker 校验后流出。
- 图片响应只用 `Cache-Control: private`，不写入 Cache API 或 CDN。静态资源默认 `private, no-cache`；只有 `/assets/` 下带 hash 的 JS / CSS / 模型（.onnx）/ .wasm 是 `private, max-age=31536000, immutable`（`cacheHashedAsset()`，SPA 回退出来的 index.html 不算）。所有响应默认带 `Vary: Cookie`，只有照片字节（`/api/a/*`）和这些带 hash 的构建产物不带（`withSecurityHeaders()` 的 `varyCookie`）：Access 每次会话续期都会换 cookie，带着它浏览器会把缓存过的缩略图、预览全部作废重新下载。
- 前端不加载任何第三方资源，CSP 只允许 `'self'`。唯一的例外是地图底图：`connect-src` / `img-src` 放行 `https://tiles.openfreemap.org`，不放行脚本；照片相关的请求永远只走本站。
- 写请求要带 `X-Requested-With: nana`，并且是同源请求。唯一例外是 `apps/extension` 的固定 Chrome 扩展身份：通过 Access 后可以读取 `/api/me`、`/api/folders` 和调用 `POST /api/imports/image`，其他 API 不加 CORS，其他写请求仍只接受同源；CORS 预检不读写数据，真实请求照常鉴权。
- 设备端处理（`apps/device`）用主人自己的 Access 登录（`cloudflared access token`，`cf-access-token` 头），走同一个 `authenticate()`，不允许为它加服务令牌或任何第二种身份。`/api/device/*` 只能读被认领、还在运行的任务的输入文件，只能写这个任务当前计划里的派生文件 key（key 带版本号，期间被旋转过就对不上）。设备界面的浏览和上传直接用和浏览器相同的接口（`/api/folders`、`/api/a`、`/api/uploads`），不加任何设备专用的接口。设备界面（`localhost:7878`）本身没有登录：设备登录过之后，能打开这台电脑 7878 端口的人都能浏览照片，这是主人接受的取舍（端口只绑定 127.0.0.1，校验 Host 头，写操作要带 `x-nana-device: 1`）。
- 日志里不记录文件名、GPS、描述，只记 ID。

## 成本规则（`pnpm check:cost-rules` 会做静态检查）

- **不使用 Durable Object alarm。** DO 只在收到请求时运行。
- **不使用 `@cloudflare/containers` 的 `Container` 类。** 它在容器运行期间会不断自我续期 alarm。改用原生的 `ctx.container`，再配合 `setInactivityTimeout`。
- **不使用 R2 事件通知。** 派生文件写回同一个桶会再次触发处理。
- **Worker 不请求自己的域名**，DO 之间不互相调用。
- **只有 `jobs.ts` 里的 `createJob` / `createJobs`（原图压缩的批量操作）/ `enqueueJob`（上传完成、拼接 / 切割新建条目）/ `requeuePending` / `retryFailed` 可以往队列里投递消息。** `requeuePending` 的自动调用只有设备端交还云端后的补发（`requeueAfterDevice`），其余都是用户点击。 队列消费者从不自己投递。`createJob` 入队失败时删掉刚插入的任务再抛错；上传完成（`complete`）用 `jobInsert()` 把“条目改成 pending”和“建任务”放进同一个 batch，再 `enqueueJob`，入队失败只记日志（任务留在 D1，“重新排队”可以补发）。创建上传时条目和上传记录也在同一个 batch 里写，不会留下空条目。D1 的 `jobs` 表是唯一的真实状态，每个任务最多尝试 `MAX_JOB_ATTEMPTS` 次。
- **清空回收站走独立的 `nana-purge` 队列**（`src/trash-purge.ts`，`wrangler.jsonc` 里 `max_concurrency = 1` 串行，不需要锁）：只由用户点“清空回收站”（`POST /api/trash/empty`）时一次性投递 `ceil(剩余数 / PURGE_BATCH) + 1` 条消息，每条消息删最多 `PURGE_BATCH`（1000）张，最后一条发现没有剩余时清掉状态并让列表缓存失效。消费者从不自己投递、没有自我触发；队列 `max_retries` = 5，只覆盖 R2 / D1 的临时故障，不启动容器、不算任何任务的尝试次数。进行中状态是 D1 的单行表 `trash_purge`（cutoff = 点击时刻），回收站列表据此把 `deleted_at <= cutoff` 的条目置灰，`GET /api/sync` 的 busy 包含它（前端靠它轮询刷新）。最坏情况每次点击的队列操作 ≈ 回收站张数 / 1000 条消息，串行消费，没有循环。
- **只能通过 `processorStub(env, slot)` 获取 Processor**，`slot` 必须来自 `UsageGuard.acquireSlot()`，用完 `releaseSlot()`。池里固定只有 `PROCESSOR_POOL_SIZE`（32）个名字，Processor 也会拒绝在池外启动容器。同时运行几个容器由 `DEFAULT_PROCESSORS` 决定（4 个），设置页可以临时调高（`setProcessorsOverride()`，最长 7 天，到期自动回落，也可以提前结束：`clearProcessorsOverride()`）。队列 `max_concurrency` 等于 `PROCESSOR_POOL_SIZE`，多出来的消费者在 UsageGuard 里等槽位（最多 `SLOT_WAIT_MS`，不轮询），等不到就延迟重投，不算任务的尝试次数。延迟重投会消耗队列的 `max_retries`，所以它是 100（平台上限，`check:cost-rules` 只允许 ≤ 100）：太小的话，积压几千个任务时消息等槽位就耗光次数、进死信队列，任务永远停在 pending。重投不启动容器，同时最多 32 个消费者在等，每天最多约 7700 次。消息到达时任务正在运行（还没超过 `JOB_STALE_MS`）不 ack，而是延迟 `JOB_STALE_MS` 再看（`recheck`）：消费者中途被杀掉（部署、超时）后的重投靠它在过期后重新认领，否则任务永远停在 running。
- 容器：`enableInternet: false`，不允许 keepAlive，每个任务都有硬超时，超时就 `destroy()`。空闲 `CONTAINER_INACTIVITY_MS`（30 秒）后由运行时停止；任务结束时如果没有 pending 任务、`UPLOAD_ACTIVE_MS` 内也没有新建上传，消费者在归还槽位之前直接停掉容器（`stopIfIdle`）。队列消费者单次最多 15 分钟，转码超时不会超过任务剩下的时间（`RunningJob.deadline`），不够就不转、保留原件（转不动别丢文件）。
- 启动容器之前必须先 `UsageGuard.reserveJob()`，结束后调用 `recordContainer()` 记录实际时长。
- UsageGuard 只防失控，不限制正常用量：每天的容器时长 / 任务数 / 上传量只记账和显示。熔断条件只有两个：本月（UTC 自然月）容器的估算超额费用（`containerCost()`，扣掉免费额度、CPU 按满载算）达到月度上限（默认 `DEFAULT_MONTHLY_BUDGET_USD` = $10，设置页可改，范围 `MIN/MAX_MONTHLY_BUDGET_USD`，存在 UsageGuard 里不过期）；同一条目一小时内自动重试（任务的第 2 次及以后的尝试）超过 `MAX_RETRIES_PER_ASSET_PER_HOUR`（6）次，或者全部运行（包括旋转、加载原图、手动重试这些用户操作新建的任务）超过 `MAX_PROCESS_PER_ASSET_PER_HOUR`（30）次。Workers / DO / D1 / R2 按次计费的部分不熔断，由 `wrangler.jsonc` 的速率上限封顶；没有账户级的看门狗（要额外的 API 令牌，部署太复杂），改为上传面板估算这一批的容器费用（`upload/estimate.ts`：本月平均每个任务的容器时间 × 张数，任务太少时用默认值，费用是 `containerCost()` 的增量），会超过月度上限或超过 $1 时建议设备端处理；只读一次 `GET /api/guard`，不轮询。超过月度上限时 `POST /api/guard/resume` 返回 409，必须先调高上限。因为同一条目反复处理而熔断时，UsageGuard 记下条目 id（`trippedAssetId`），成本防护页列出它的全部任务（`GET /api/jobs/asset/:id`，最多 50 个，`settings/AssetJobs.tsx`），可以停止排队中 / 卡住的任务（`POST /api/jobs/cancel { ids }` → `cancelJobs`，记成 failed、`last_error = cancelled`，熔断时也允许，之后可以照常重试），再恢复。
- Cron 每次处理的数量都有上限，不会自我触发。同一个 Cron 里的几件事互相独立（`settleAll()`），一件出错不影响其他的；批处理里单条数据出错不能让整批停下，否则它每次都排在最前面，后面的永远轮不到。
- 设备端处理：设备租约（`DEVICE_LEASE_MS`，2 分钟，记在 UsageGuard，没有定时器）有效时，消费者用 `UsageGuard.gate()` 得知后，设备会做的任务（`jobs.ts` 的 `DEVICE_KINDS`；compose 不算）直接 ack，不占槽位、不启动容器，任务留在 D1 等设备认领；设备每次认领续租，空闲时每 `DEVICE_POLL_MS`（10 秒）一次，一直开着每天约 8640 次请求。设备交还云端时补发一批，设备突然消失时由每小时 Cron 补发（每次 `RESUME_BATCH`）。设备的任务同样走 `reserveJob()`（循环熔断）和 `MAX_JOB_ATTEMPTS`，熔断时不能接管；设备的处理时长不记入容器费用。
- compress 任务（原图压缩，`src/compress.ts`）只有 1 次容器调用（`/tasks/compress`），只由用户在“原图压缩”页点击触发，每次请求最多 `COMPRESS_BATCH_MAX` 张，每张最多压缩一次；不能压缩、不值得压缩的记成 `compress_state = 2`（原因在 `compress_skip`）不再是候选。选了分辨率上限时，已压缩的和只是不值得压缩的照片超过上限还能再处理一次，缩小之后不再超过同一上限，所以同一上限下每张最多再处理一次。
- compose 任务（拼接 / 切割生成的新照片，`src/compose.ts`）：1 次 compose（`/tasks/compose`，生成原件）+ 1 次 derive（同一个任务里直接跑 `processAsset`），不创建新任务；只由用户点击触发，一次拼接 1 个任务（最多 `COMPOSE_STITCH_MAX` 张拼成 1 张）、一次切割每块 1 个任务（最多 `COMPOSE_SPLIT_MAX` 块）。原件已经生成过的重试只跑 derive。
- 一个 process 任务最多调用容器：1 次 derive（指纹和人脸都在里面）+ 每个附件 1 次 meta + 非 HEVC 普通视频 1 次 transcode（转成 HEVC 后替换原件、删旧原件，`transcodeToHevc` / `hevcKey`）；它不创建新任务。只存 HEVC：已经是 HEVC 的不转，Live Photo 的动态部分不转。转码失败让任务重试（原件始终不丢）；超过 `MAX_TRANSCODE_DURATION_MS` / `MAX_TRANSCODE_BYTES` 或时间不够的不转、保留原件。`video_preview`（H.264 预览）不再生成，只是历史遗留的 role，读取 / 清理逻辑保留。rotate 任务（编辑：旋转 / 裁切 / 打码，“加载原图”）只有 1 次 derive。
- 重试也不会成功的错误（比如完整性校验失败）抛 `permanent: true`，直接失败。
- 前端：不允许 `refetchInterval`；重试和轮询都必须有次数或时间上限。
- 新增任何会持续或重复运行的东西（新的 Cron、队列、DO、循环、轮询）之前，先写清楚它的上限，以及它在最坏情况下每天的费用。

## 上传与处理流程

1. 没有单独的上传页。文件来自顶栏的“上传”菜单（在文件夹页面显示“上传文件到这个文件夹”；文件夹页自己不再放上传按钮）、文件夹卡片的右键菜单（都直接打开系统选择器，`upload/picker.tsx` 的 `pickUpload()`，必须在点击事件里同步调用；浏览器不能在一个选择器里同时选文件和文件夹，所以分两项），或者拖到任意页面（`upload/DropUpload.tsx`）。上传到哪里：文件夹页面是这个文件夹，其他页面都是根目录（`useUploadTarget()`）。选择或拖进来的文件夹按目录结构建子文件夹。浏览器配对文件（`apps/web/src/upload/group.ts`），在 Web Worker 里算 SHA-256，然后 `POST /api/uploads`（重复的直接返回 409）。
   读本地文件（算校验和、读分块）由 `upload/read.ts` 限流：同时最多 2 个，连续 60 秒读不到数据（NAS / 网络盘断开）就放弃并暂停整个队列，等用户点“继续”。卡住的读取会一直占着浏览器进程的线程、网页取消不了，占满后整个浏览器会卡死，所以不要放宽限流，也不要用 `<img>` / blob URL 读本地文件（上传面板不显示本地缩略图）。
2. 按 20 MB 分块 `PUT /api/uploads/:id/parts/:n`，分块先读进内存再发，重试不再读盘；失败时取消没传完的上传。第 1 块会按文件头校验类型（`src/sniff.ts`），不认识的直接拒绝。
3. 所有文件 complete 之后，条目变成 pending，`createJob(process)`。超过 `UPLOAD_ABANDONED_MS`（1 小时）还是 uploading 的条目算上传中断：文件夹页面列出它们的文件名；重新上传其中的文件时不算重复，旧条目（包括已经传完的文件）会被删掉，换成新条目。
4. 队列消费者调用 Processor DO，DO 从 R2 读原件交给容器。容器返回元数据、sha256、缩略图和预览，DO 把结果写回 R2。`src/process.ts` 负责校验完整性、解析 EXIF（`src/exif.ts`）、写 D1、合并 Live Photo、把非 HEVC 视频转成 HEVC。
   进度：`GET /api/jobs/active`（`src/progress.ts`）返回这一批的完成数、最近 10 分钟的速度和正在处理 / 排队的任务（带文件名），显示在 `/settings/processing`；有任务时每 5 秒刷新，最多 120 次。资料库同步（`apps/web/src/library/sync.ts`）：上传和处理期间不用刷新页面，列表会自己更新。每 10 秒读一次 `GET /api/sync`（`data_version`：条目的任何变化都加一，包括上传和处理的中间状态；+ 是否还有 pending / running 任务，只读 2 行），版本变了才 `invalidateLibrary()`，最多每 30 秒一次；由打开应用、每传完一项、文件夹页看到正在处理的项触发，每次触发后最多检查 360 次（1 小时），没有上传、没有任务时立即停止，后台标签页不检查，出错即停。卡住或消息丢失的任务可以点“重新排队”（`POST /api/jobs/requeue` → `requeuePending`，熔断时拒绝；有排队或卡住的任务时一直显示；卡住的先发，其余按 `updated_at` 从旧到新，补发时把 `updated_at` 改成现在，连点会轮到下一批），也可以在列表里逐个停止排队中 / 卡住的任务（`cancelJobs`，之后在“处理失败”里重试）。失败的任务列在同一页（`GET /api/jobs/failed`，最近 `RETRY_FAILED_MAX` 个，带文件名），可以单个或全部重试（`POST /api/jobs/retry { ids }` → `retryFailed`，每次最多 `RETRY_FAILED_MAX` 个，只重新入队确实是 failed 的，熔断时拒绝）。
5. D1 读取：每个 `/api` 请求用一个 D1 会话（`src/dbcache.ts` 的 `openSession()`），可以读就近的副本（需要在后台打开读复制，见 `docs/deploy.md`）；前端 `api.ts` 把响应里的 `X-D1-Bookmark` 带回下一次请求，保证读到自己刚写的数据。会话只有 `prepare` / `batch`，API 代码里不要用 `env.DB.exec()` 之类的方法。列表接口（`conditionalGroups()` 名单）带 ETag = 部署版本 + 所依赖分组的版本号（`cache_versions`，迁移 0013 的触发器维护），没变就回 304，只读一两行。分组：`library`（时间线、地图、文件夹详情和列表、相册、收藏、归档、回收站、搜索；只在可见的条目（ready 或回收站里的）、相册、文件夹变化时加一，上传和处理的中间状态不改它）；`people`（人物列表 / 详情 / 照片 / 文件夹里的人物：people、faces 里影响结果的列、face_scans）和 `smart_sets`（主题列表 / 详情 / 样本 / 建议 / 结果），这两组同时带上 `library`。名单里只能放结果只取决于所依赖的表、和当前时间无关的接口；只是偶尔和时间有关的，那一次响应设 `Cache-Control: private, no-store`（`NO_STORE`），中间件就不给 ETag（主题正在更新时）。文件夹里还没处理完的条目和时间有关，单独走 `GET /api/folders/:id/unfinished`（不带 ETag，只读未完成的行，`assets_unfinished` 索引）。0011 的 `data_version` 只留给 `/api/sync`（迁移 0018 去掉了相册上的触发器，只跟着条目变）。因为有触发器，D1 的 `meta.changes` 会多算，计数一律用 `RETURNING`。
   **不收集统计信息**（不跑 `ANALYZE` / `PRAGMA optimize`，迁移 0019 删掉了 `sqlite_stat1`）：`deleted_at` 几乎全是 NULL，ANALYZE 会把 `deleted_at = ?` 估成几十行，规划器转而顺着 `assets_timeline` 每个文件夹扫一遍整个资料库（线上 4800 万行、26 秒）。列表查询靠部分索引、`INDEXED BY` 和 `CROSS JOIN` 固定执行计划，`test/query-plans.test.ts` 在没有统计信息和线上那份失真的统计信息下都检查一遍。
   查询计划：不能指望有统计信息（全新部署没有 `sqlite_stat1`）。没有统计时 SQLite 遇到 `ORDER BY taken_at DESC, id DESC` 会选 `assets_timeline`、逐行过滤，读完整个资料库。所以列表查询要么有形状完全一致的部分索引（`assets_folder_visible`、`assets_favorite_visible`，迁移 0018），要么写明 `INDEXED BY`（文件夹、地图），要么用 `CROSS JOIN` 从小的一边出发（连拍、人物、按人物筛选、文件夹详情的子树统计）。`test/query-plans.test.ts` 记下接口实际执行的 SQL，用 `EXPLAIN QUERY PLAN` 检查；新增列表查询时加进去。同一个请求里互不依赖的几条查询放进一个 `batch`（`/assets/:id`、`page()` 第一页的每月张数）。
   条目的状态不再写 `processing`（上传完是 `pending`，处理完是 `ready`；任务的 `running` 已经说明在处理），旧数据里可能还有，读取时和 `pending` 一样对待。
6. 文件读取：`GET /api/a/:id/:role`（`src/files.ts`），只用 private 缓存，支持 Range。带版本号 `v` 的派生文件（缩略图、预览）先按 `derivedKey()`（`src/derived.ts`）直接读 R2，不查 D1；读不到再查 D1。

原件的 key 按类型分前缀（`src/keys.ts`）：普通照片（含 RAW，以及压缩 `c-`、拼接 `m-` 后的原件）在 `oa/{assetId}/{fileId}`，视频和 Live Photo（含 `live_video`、海报 `lp-`）在 `o/{assetId}/{fileId}`。`oa/` 前缀可以配 R2 生命周期规则，到期转 Infrequent Access 省存储费（建议 30 天后转换：IA 有 30 天最低存储期，新照片处理、压缩都要读原件）；读取、下载、删除都按 D1 的 `r2_key` 走，不依赖前缀。存量原件用 `scripts/migrate-originals-to-ia.mjs` 分批迁移。

## 设备端处理

- 目的：开着 Docker 时，上传的照片由主人的电脑处理，不启动 Cloudflare 容器。`apps/device/compose.yaml` 构建 `apps/processor/Dockerfile` 的 `device` 阶段（同一套依赖、模型和 `lib.mjs`；Cloudflare 构建最后一个阶段 `processor`）。界面在 `http://localhost:7878`（左边相册、右边正在进行的任务；设置是同一页面里的 `#settings` 视图，不跳转页面，否则正在发送的上传文件句柄会丢），端口只绑定 127.0.0.1，并校验 Host 头；写操作要带 `x-nana-device: 1`。
- 服务端（`src/device.ts`）：计划的 `derive` 带 `crop` 和 `mask`（打码，有打码时也要上传 `outputs.base`）。`claim` 原子认领（`CLAIMABLE_SQL`，和消费者同一个条件）并续租，每个任务返回计划（`planJob()`，和 `process.ts` 的两个 handler 一一对应）。设备下载输入、本地处理、上传派生文件，`complete` 时用 `precomputedProcessor()` 冒充 `ProcessorLike`，跑和容器路径**完全相同**的 handler（`processorHandlers`）；handler 实际的参数和计划不一致就返回 ok: false，任务退回 pending 重新处理，不会写错。认领凭证是 `jobs.started_at`（被别人重新认领后 409 `claim lost`）。收尾统一用 `settleJob()`。`release` 把没做完的任务退回且不算次数（设备正常退出时）。
- 设备端（`apps/device/main.mjs`）：启动自检（模型可读、vips / exiftool / ffmpeg 可用）通过才接管；默认启动时自动接管；连续失败 5 次自动交还云端；网络错误 10–60 秒退避；`docker compose stop` 时退回手上的任务并交还云端。界面的服务器队列走 `GET /api/device/queue`（只有计数和租约）。界面显示正在处理的照片：用本机刚生成的缩略图（`deriveTask` 的 `onStep`，不额外解码）；缩略图只在设备进程的内存里，最多保留最近 30 张。
- 本机文件（`runner.mjs` 的 `fromLocal`）：不挂载任何本机目录（NAS 没连上时 Docker 会因为挂载源不存在而启动失败，已经去掉），只用设备界面上传时的暂存文件。计划的每个输入带 `name` / `sha256`，按大小找暂存的候选（同名优先），复制到临时目录时算 sha256，对上了再请求 `GET /api/device/jobs/:id/input/:fileId/sha256`（Worker 用 `DigestStream` 对 R2 上的对象算一遍，代替下载后的完整性校验；只给不超过 `DEVICE_VERIFY_MAX_BYTES` 的文件 sha256），也对上才不下载。任何一步对不上或出错都照旧下载。流式下载用 `node:http(s)` 而不是 `fetch`（undici 在 body 暂停时遇到服务器关连接会断言失败，进程直接退出）。
- 设备界面的“相册”：和网页版一样浏览文件夹、子文件夹和照片，在哪个文件夹就上传到哪里（按钮或拖放，拖进来的文件夹按目录结构建子文件夹）。浏览只代理三个只读接口（`main.mjs` 的 `LIB_ROUTES`：文件夹详情、文件夹里的照片、缩略图，参数都校验，不是通用转发），只在打开、切换文件夹、加载更多和上传完成后（每 10 秒最多一次）请求，不轮询。
- 设备端上传（`apps/device/upload.mjs`）：网页只负责读文件：把清单交给设备程序，设备按需要逐个来要（`upload/next`），网页 `PUT /api/upload/file/:index` 把 File 流式推过去（同时最多 2 个）。设备分组（和浏览器共用 `packages/shared/src/group.ts`：这个文件不能 import、只能用可擦除的 TS 语法，设备端用 Node 直接加载，Docker 里按同样的相对路径放在 `/packages/shared/src/`）、边收边算 sha256，按和浏览器完全相同的协议调用 `/api/uploads`（409 重复、503 熔断时停下等用户点“继续”）。上传用的那份留在暂存目录（容器的临时目录，启动时清空）：设备在接管时，认领到这张照片的任务由 `fromLocal` 通过 `candidates()` 找到它（同样核对大小 + sha256，服务器再核对 R2 上的那份），复制走就删（`used()`），不下载原图；没接管时上传完就删。同时上传 6 个条目（和网页相同）。暂存上限 `STAGE_MAX_BYTES`（4 GB）/ `STAGE_MAX_GROUPS`（32），满了先删掉最早的等处理的暂存文件（`#evictReady()`，那些任务照常下载原图，上传不被本机处理速度拖住），只有还没上传完的就占满时网页才等，等处理的暂存文件 `STAGED_TTL_MS`（2 小时）后过期（任务照常下载）、交还云端时全部删除。文件句柄只在网页里，关掉网页剩下的文件发不了，界面提示重新选择或取消。
- 性能：`onnxruntime-node` 的 `run()` 在调用线程上同步执行，所以设备端把推理放进 worker 线程池（`apps/device/inference.mjs`，按 CPU 数 1–4 个 worker，经 `lib.mjs` 的 `setSessionFactory()` 接入；容器仍在本线程、1 个推理线程）。exiftool 是常驻进程（`lib.mjs` 的 `ExifTool`，`-stay_open`，容器 1 个，设备端 `setExiftoolProcs()`），读不了的文件按 JSON 里的 `Error` 判失败，和单独启动时的退出码一致。推理进行中不能 terminate worker（onnxruntime 会中止整个进程）。
- 架构：Cloudflare 的镜像是 linux/amd64，Apple Silicon 上的设备端是 arm64，onnxruntime 的 int8 计算略有差别：phash 完全一致，CLIP 余弦约 0.99（高于所有阈值，混用没有问题）。
- 本地开发：站点地址填 `http://host.docker.internal:8787`（http 只允许本地主机名，不需要登录）。

## 整理与原图压缩

- 整理（`routes/OrganizePages.tsx`）：重复照片、原图压缩。桌面端是侧边栏的“整理”（`/organize`，列出两个入口；进入其中任何一页时它都算选中），移动端没有单独的标签，两个入口平铺在资料库首页（同一份 `ORGANIZE_ITEMS`），这几页在移动端算“资料库”标签。两个子页面的标题带“整理 ›”面包屑（`OrganizeTitle`），在 `motion.ts` 里不是顶层页面（从右推入）。
- 原图压缩（`/compress`，`src/compress.ts`，容器 `lib.mjs` 的 `compressTask`）：三个视图。待压缩：没处理过的 JPEG / PNG 原件按大小倒序列出（`GET /api/compress/candidates?min=`，部分索引 `asset_files_compress`，排队中的不列）；已压缩 / 不压缩：`GET /api/compress/done?state=compressed|skipped&reason=`（`asset_files_compress_done`），不压缩的按原因（`compress_skip`，shared 的 `COMPRESS_SKIP_REASONS`，迁移 0028 之前的是 NULL = `unknown`）筛选、说明原因，`/summary` 的 `reasons` 是各原因的张数。列表视图，选中后“压缩原图”（`BarContext` 的 `compress`，带页面上选的 `maxPixels`；先 `confirmDialog` 说明不能恢复并估算容器费用）→ `POST /api/compress { ids, maxPixels }` → compress 任务。
  - 缩小分辨率：`maxPixels` 是 0 或 `COMPRESS_TARGET_PIXELS` 的一档，记在原件的 `compress_target` 上（任务和重试运行时读它），只应用于 JPEG。超过上限的按比例缩小（`vips thumbnail --size force --no-rotate`，按文件里存的方向），EXIF 子 IFD 的 PixelX/YDimension 原地改成新尺寸（`patchExifSize()`）；Worker 按对应关系改 `assets.width / height`（显示方向），`preview_target` 不超过新的长边。`COMPRESS_HARD_SKIPS`（带附图、特殊编码 / 色彩、动态 PNG、过大）缩小也不处理。设备端的计划带 `maxPixels`，结果带尺寸；该缩小却没缩小（旧版设备端）时任务失败。`source_sha256` / `source_size` 始终是最早那份原图的。
  - 容器：JPEG 只处理 8 位 Huffman 编码、1 或 3 通道、主图后面没有附加数据（MPF 增益图 / 景深图、动态照片视频）的文件（只有 MPF 声明的 Large Thumbnail 预览图的照常压缩，预览图丢掉，`onlyPreviewsAfter()`；尼康的 JPEG 都带两张）；`vips copy` 按 `COMPRESS_JPEG_QUALITY`（90）重新编码（4:2:0 的保持 4:2:0，其余 4:4:4；渐进的保持渐进），`keep=none` 之后把原图 SOS 之前的 APPn / COM 段逐字节搬回去（不搬 APP14 和 MPF）。静态 PNG 按同一质量转成同尺寸 WebP，保留透明通道；动态 PNG 记为 `animated` 并跳过。省不到 `COMPRESS_MIN_SAVING` 的跳过。校验：完整解码、尺寸一致、缩到 1024 后逐像素平均差值 ≤ `COMPRESS_MAX_DIFF`，JPEG 还检查通道和关键 EXIF，任何一项不对就抛错（原图不动）。
  - Worker：压缩后的写到新 key（`compressedKey()`：普通照片是 `oa/{assetId}/c-{jobId}-{attempts}`，Live Photo 是 `o/{assetId}/c-{jobId}-{attempts}`，R2 按 sha256 校验，Content-Type 按输出格式），然后一条 UPDATE 把原件那一行换成新文件（条件是 r2_key / sha256 还是开始时读到的），更新 MIME 和下载文件名扩展名，记下 `source_sha256` / `source_size`、`compress_state = 1`，最后删旧对象。没换上就删新 key。缩略图、预览、指纹、人脸都不重做。
  - 压缩前的 sha256 留在 `source_sha256`：`uploads.ts` 的去重同时查它，重新上传原始文件仍算重复。process 任务写 CRC32 时按 sha256 定位，不会把旧文件的 CRC 写到压缩后的文件上。
  - 设备端：计划带 `compress` 和输出 MIME，设备跑同一个 `compressTask`，把结果按对应 Content-Type 上传到 `outputs.compressed`（`OUTPUT_FILES` 比派生文件多这一项），complete 时 Worker 对 R2 上的那份算 sha256 核对后才换。

## 拼接与切割

- 入口：多选栏和右键菜单，选了几张是“拼接”、只选一张是“切割”（`SelectionBar.tsx` 的 `composeItem`，弹窗在 `library/ComposeDialogs.tsx`）。拼接可以调整顺序、选纵向 / 横向；切割选方向和块数（先均分），切线可以拖动。
- 服务端（`src/compose.ts`）：`POST /api/compose/stitch { ids, direction }`、`POST /api/compose/split { id, direction, cuts }`。新建条目（pending，处理好之前看不到）+ `compose_specs`（迁移 0032，生成方法和 `group_id`）+ 每个新条目一个 compose 任务，同一个 batch；拍摄时间、位置、描述、文件夹、归档沿用（第一张）原照片，时间和位置写 `meta_locked`，收藏是任意一张收藏过就收藏。视频、打码过的、没处理完的拒绝；结果超过 `COMPOSE_MAX_PIXELS` / `COMPOSE_MAX_EDGE`、切出来的块小于 `COMPOSE_MIN_PIECE_PX` 拒绝；熔断时拒绝。
- 新照片的原件是重新生成的 JPEG（`COMPOSE_JPEG_QUALITY`，sRGB，不带色彩配置），按照片现在看起来的样子（EXIF 方向、用户旋转、裁切）处理，key 是 `oa/{assetId}/m-{jobId}-{attempts}`，按容器算的 sha256 写入 R2，原照片的原件 sha256 对不上就失败（permanent）。拼接时每张缩到最窄（纵向）/ 最矮（横向）那张，不放大、没有留白。元数据只从第一张复制拍摄时间和 GPS；切割的还有相机和镜头，拼接的不带（相机拍的、长宽比 ≥ 2 的会被当成全景）。
- 容器（`lib.mjs` 的 `composeTask`）：请求体是几个原件首尾相接（`saveInputs` 按 `x-inputs` 里的大小切开，DO 用 `concatStreams` 拼）；每张先 `vips thumbnail`（不缩放，只转正方向、转 sRGB）、铺白透明、旋转、裁切；拼接不用 `join` / `arrayjoin`：宽度相同的图上下相接时原始像素就是首尾相接，每张 `rawsave` 后追加到一个文件再 `rawload`，左右拼接先把每张转 90° 再整体转回来。
- 前端：提交之后原照片盖着黑色遮罩（`processing.ts` 的 `watchCompose()`：每 3 秒查一张新照片的 `jobs_active`，最多 200 次，全部没有任务、出错或到上限时去掉）。
- 收尾（`finishGroup`）：同一次操作的新条目全部 ready 时，`compose_specs.finished_at` 抢到的那个任务把原照片移进回收站、把新条目加进原照片所在的相册（只做一次）。有一张失败时原照片不动。
- 设备端不做 compose：claim 只认领 `DEVICE_KINDS`，设备接管时消费者照常用容器处理 compose 任务。

## 从 Instagram 导入

- 入口只在顶栏“上传”菜单（`router.tsx`，`upload/instagram.tsx` 的弹窗），图片固定存进根目录下的 `INSTAGRAM_FOLDER`（“Instagram”），和当前所在的文件夹无关。只支持公开帖子，视频跳过。
- 服务端（`src/instagram.ts`）：`POST /api/imports/instagram/resolve { url, tzOffsetMin }` 读 `https://www.instagram.com/p/{code}/embed/captioned/`（不登录；帖子的常规页面和接口会重定向到登录页），从页面里的 `contextJSON` 取 `gql_data.shortcode_media`；嵌入页没有发布时间，用媒体 ID 换算（`postTime()`：`(id >> 23) + 1314220021721` 毫秒）。返回每张图的媒体 ID、CDN 地址、文件名（`账户名-YYYYMMDD-NN`，按浏览器时区）和是否导入过。`POST /item` 一次一张：下载、按文件头判断类型（只收图片）、sha256、写 R2，条目（pending，`client_mtime` = 发布时间，Instagram 去掉了 EXIF）+ 文件 + `instagram_imports` + process 任务同一个 batch，再 `enqueueJob`。
- 去重按 Instagram 的媒体 ID（`instagram_imports`，迁移 0034，随条目级联删除）：CDN 每次给的字节不一定相同（会重新编码），sha256 对不上；sha256 去重照样做。
- 安全：只请求 `www.instagram.com` 的嵌入页和 `*.cdninstagram.com` / `*.fbcdn.net`（`isCdnUrl()`，https、不带端口和用户名），`redirect: "manual"` 不跟随重定向，响应有大小上限（`INSTAGRAM_MAX_PAGE_BYTES` / `INSTAGRAM_MAX_BYTES`）、超时 `INSTAGRAM_FETCH_TIMEOUT_MS`。日志只记条目 id，不记账户名。
- 成本：只由用户点击触发，没有 Cron、不重试；一个帖子最多 1 + `INSTAGRAM_MAX_ITEMS`（20）个外部请求，前端一次只发一个，受 `API_LIMITER` 限制。之后的处理和上传一样（每张 1 个 process 任务），熔断时 `item` 返回 503。

## 时间线与查看器

- `GET /api/timeline/buckets` 返回每月张数；`GET /api/timeline/month/:ym` 返回一个月的紧凑数组（`src/timeline.ts`）。
- 相似照片折叠（`src/stacks.ts`，迁移 0037）：同一天里 phash 汉明距离 ≤ `STACK_MAX_HAMMING` 而且 CLIP 余弦 ≥ `STACK_MIN_COSINE` 的一系列照片共用 `assets.stack_id`，时间线折叠成一张封面（收藏优先，否则最早），条目第 10 项是 stack_id，前端右下角显示 `+N`，**点击在原地展开**（不跳转页面）。判定比重复照片（≤4 / ≥0.96）宽松，两个阈值在 shared 的 `limits.ts`，按真实库校准后在设置页重新整理即可全库生效。分组只用 D1 里已有的指纹：不用 Vectorize、不启动容器、没有新的队列或 Cron。
  - 增量：process 任务写指纹成功后跑 `maybeStack()`，只读当天的候选（`assets_day` 部分索引，写明 `INDEXED BY`）：各组最早的一张当代表 + 未成组的单张，phash 粗筛 + 余弦复核，优先并入已有的组（避免裂组），和代表比而不是链式合并（避免传递性失控）。读取上限 `STACK_DAY_MAX` / `STACK_LEADER_MAX`，超过就跳过这张交给补建；最坏每张约 2500 行 D1 读取，典型几十到几百行。失败只记日志，不让任务失败。
  - 补建：只由用户在设置 › 相似照片（`/settings/stacks`）点击触发，前端顺序请求（最多 `STACK_BACKFILL_REQUESTS` 次，出错即停），每个 chunk 最多 `STACK_BACKFILL_DAYS` 天 / `STACK_BACKFILL_ROWS` 行，按天整体重新聚类（`clusterDay`），进度记在 `stacks_state`（cursor 按 `local_day` 升序），可断点续跑、可重置重跑。超过 `STACK_BACKFILL_DAY_MAX` 张的天跳过。全库一次性约每张 2 行读取加少量写入，38 万张约 $1–2 的 D1 费用，0 容器费用。
  - 读取时分区键是 `stack_id || '|' || local_day`（改过时间的成员自动散开，不用维护）；封面、可见性、张数和连拍一样在读取时算，删除 / 归档 / 恢复零维护。`?stacks=0` 不折叠相似照片（连拍照常），开关是这台设备的偏好（`ui/stacks.ts`）。成员接口 `GET /api/stacks/:id/assets?day=`（`assets_stack` 索引，CROSS JOIN，带 ETag）；“不折叠这组”（右键菜单）→ `POST /api/stacks/:id/dismiss`：整组记进 `stack_dismissed`（随条目级联删除），以后增量和补建都跳过。
  - 前端：展开状态存在查询数据之外（`timeline/expand.ts`，stackId → 锚点封面），月份卸载 / 数据刷新都保持；`MonthSection` 把展开的封面换成成员（`stackQuery` 按需取，拍摄时间倒序），布局重算、月份高度实测（`measureElement`），下方月份自动下移。查看器导航和 Shift 范围选择走“有效列表”（`timeline/effective.ts`）。折叠态选择 / 右键作用于整组，展开后逐张。界面测试：`node scripts/perf/stacks-ui.mjs <截图目录>`（先灌 `seed-50k.sql` + `seed-stacks.sql`）。
- 前端（`apps/web/src/timeline/`）外层按月虚拟化，月内只渲染视口上下 1200px 内的行。时间线的每个月和文件夹 / 相册等列表（`AssetGrid`）共用 `library/GridWindow.tsx`：渲染范围按 400px 取整（滚动不跨步长不重新渲染），二分查找行，离开范围的格子卸载。DOM 节点数和照片总数无关：5 万张时最多约 1100 个节点、100 个格子。改动布局或虚拟化之后，重跑 `scripts/perf/timeline-perf.mjs`。
- 右侧拖动条（`timeline/Scrubber.tsx`）：悬停、拖动或刚滚动过时露出半圆手柄。鼠标拖动时页面跟着滚；触屏拖动时只有手柄和月份标签跟着手指，松手才跳过去（iOS 上手指按着时用 `scrollTo` 滚页面，之后触摸事件的坐标会差出刚滚过的距离，页面在顶部和底部之间来回跳、一直是空白占位，不要改回去）。拖动期间时间线一个月份都不挂载、不请求经过的月份，列表容器的 `.scrub-placeholder` 背景（CSS 渐变画的格子）就是占位；松手后才加载停下的位置。快速滚动（`library/scrub.ts`：连续 2 次滚动事件超过每秒 8 个视口高度，降速 180ms 后恢复）同样处理，普通滚轮不会触发。拖动和悬停时不走 React：手柄、细线、月份标签直接改 `transform` 和文字，只在按下 / 松开时渲染；位置一律用 transform，不改 `top`、不对位置做过渡。有拖动条时 `<html>` 带 `has-scrubber`，整个 `<main>`（包括页头按钮）给它让出右侧位置。
- 列表也有拖动条（`library/ListScrubber.tsx`，至少 100 张、在窗口里滚动时才有；回收站按删除时间排序，没有）。只有相册、文件夹和主题的结果（`LibraryList` 的 `datedScrubber`）带年份刻度和月份标签；主题、人物、收藏、搜索等其余列表只显示手柄（`Scrubber` 的 `dated={false}`），因为主题的顺序不是拍摄时间，按顺序切出来的年份会大量重复。两种拖动条的占位、不走 React 等性能逻辑完全一样。不止一页时，第一页带回整个列表的每月张数（`page()` 的 `withMonths`，多一次聚合查询），没加载的部分按已加载部分每张的平均高度估算；不带日期的拖动条没有每月张数时只覆盖已加载的部分。拖动或快速滚动期间不加载，停下后一页一页补到停下的位置，请求数不超过总页数。
- 查看器顶栏：左边返回 + 拍摄时间（不显示地名，地名只能从地图瓦片里找），Live 按钮在返回下面；右边依次是加载原图（HD）、删除、收藏、编辑、信息（回收站里删除 / 收藏换成恢复，没有编辑）。信息面板打开后切换照片保持打开（新详情读到之前先显示上一张的）。
- 查看器打开的照片记在 URL 的 `?a=&m=` 里。照片先显示预览（长边 3840，`PREVIEW_LONG_EDGE`，覆盖 4K 和 iPad 全屏；缩略图和预览是 WebP，保留原图的 ICC 色彩配置、去掉其他元数据，像素不做色彩转换，所以 Display P3 的照片在广色域屏幕上颜色完整）；屏幕实际需要的物理像素超过预览时（主要是放大），停留 0.4 秒后叠加原图（只限浏览器能解码的格式，HEIC 只在 Safari 上加载，原图不超过 40 MB / 6000 万像素），用 CSS 转到和预览相同的角度。
- “加载原图”（查看器顶栏的 HD 按钮，`hdPlan()` in `viewer/media.ts`）：预览已经覆盖原图分辨率时只提示“已经是最高清”；浏览器能解码的原件（同上的格式和大小限制）直接叠上去，不经过容器；其他的（非 Safari 的 HEIC、RAW、超过 40 MB / 6000 万像素的）`POST /api/assets/:id/full-preview`，按原图分辨率重新生成预览并**替换**原来的预览（`assets.preview_target` 记下尺寸，`fullPreviewEdge()`：不超过原图、6000 万像素和 WebP 的 16383 上限），走 rotate 任务（1 次 derive，`FULL_PREVIEW_TIMEOUT_MS`），前端每 2 秒查一次、最多 100 次，生成好后用带 `&hd=` 的新地址叠上去。全尺寸预览不走 base64 JSON：容器把 JSON 和预览字节接在一起返回（`x-preview-transport: stream`），DO 用 `splitStream()` 把预览直接流进 R2。
  成本：每张照片最多生成一次（生成过 `preview_edge` 就达到上限，不会再触发；已有排队 / 运行中的任务不重复建），只由用户操作触发，熔断时拒绝；单次约 10–60 秒容器时间，仍受月度费用上限约束。全尺寸预览比普通预览大几倍（几 MB 到十几 MB），存储和读取流量相应增加。
- 切换时按上一次切换的方向预加载前方两张的预览，反方向一张（刚打开时按往后算；同一地址不重复请求），预加载时用 `decode()` 提前解码。已经下载并解码过的预览（`Viewer.tsx` 的 `ready`）切换过去直接同步显示，不再先露出模糊缩略图；没有的才垫一张按照片尺寸放大的缩略图。时间线跨月时会提前读相邻月份。
- Live Photo 打开时自动播放一次、桌面悬停再播放，都带声音（浏览器不允许有声自动播放时退回静音，`Still` 的 `play()`；Live 按钮用 `flushSync` + `useLayoutEffect` 在点击当时调用 `play()`，iOS 上也有声）；查看器顶栏只有一个 Live 按钮（照片上不再另放标志）：点一下播放一次，长按 / 右键切换自动播放（`ui/liveAutoplay.ts`，这台设备的 localStorage，默认打开），图标表示自动播放是否打开。
- 视频只播原件（只存 HEVC：非 HEVC 上传时转成 HEVC 再存；转不动的超长 / 超大非 HEVC 视频保留原件，浏览器能解就播，解不了显示“不支持”）。单击照片进入沉浸模式（隐藏所有按钮和信息面板，切换照片时保持），再单击恢复；等 250ms 排除双击。
- 限速：普通 API 用 `API_LIMITER`（3000/分钟），`GET /api/a/*` 用 `FILE_LIMITER`（6000/分钟）。缩略图加载失败只重试一次。

## 资料库

- `src/library.ts`：文件夹（只能删除空文件夹；移动时禁止移进自己的子树；封面取整棵子树里最近拍的最多 9 张，满 9 张拼九宫格、4–8 张拼四宫格、更少只显示一张；可以设置自定义封面 `folders.cover_asset_id`（迁移 0033，任意一张可见的照片，`PATCH /folders/:id { coverAssetId }`，`null` 恢复自动；前端 `library/FolderCoverPicker.tsx`，从这个文件夹开始逐级浏览、点照片设置），照片在回收站 / 归档 / 没处理好时退回自动封面，永久删除时外键置空；查询不能对递归 CTE 写相关子查询，否则几百个文件夹时要几十秒；卡片离视口 600px 以外时卸载图片）、相册、收藏、回收站、`POST /api/assets/batch`（每次最多 1000 个）。列表接口统一返回 `{ items, next }`，按偏移量分页，每页 500 条。
- 文件夹的列表视图（页头按钮切换，这台设备的偏好 `ui/folderView.ts`）：子文件夹一行一个（图标 / 名称 / 子文件夹数 / 文件数 / 体积 / 上次修改，体积和上次修改在 `/folders/:id` 原来的子树统计里一起算），照片走 `GET /api/folders/:id/assets?view=list`（多返回 `details`：文件名 / 原件大小 / 拍摄时间 / 时区 / 上传时间），`library/AssetRows.tsx` 按固定行高虚拟化，选择、右键菜单、拖动条和网格相同。文件名和原件大小冗余在 `assets.file_name` / `file_size`（迁移 0014，由 `asset_files` 上的触发器维护），列表不再查 `asset_files`。
- 文件夹里照片的排序（页头的排序按钮，这台设备的偏好 `ui/folderView.ts` 的 `useFolderSort()`，所有文件夹共用）：拍摄时间（默认，从新到旧）/ 文件名 / 上传时间 / 尺寸（原件大小）/ 格式（扩展名，SQL 里从 `file_name` 截取），可以选方向。接口参数 `?sort=&order=asc`（`library.ts` 的 `folderOrder()`），默认的不带参数。只有“拍摄时间从新到旧”和 `assets_folder_visible` 的顺序一致，其余照样按这个索引读出本文件夹再临时排序，不加索引（每页读一遍本文件夹的行）；最后都按 id 排，分页顺序确定。只有按拍摄时间排序时网格按天分组、拖动条带年份 / 月份（`withMonths`）。子文件夹不受影响。
- 归档（`assets.archived`，迁移 0024）：归档的照片不出现在时间线（首页，按月张数也不算）、文件夹和相册里，文件夹 / 相册卡片的张数、体积和封面也不算；文件夹 / 相册页勾选“显示归档照片”（地址的 `?archived=1`，`useShowArchived()`，接口同名参数）时才列出。集中在归档页（`/archive`，`GET /api/archive/assets`，部分索引 `assets_archived_visible`，侧边栏和资料库首页有入口）。搜索、地图、人物、主题、收藏、连拍页照常显示。操作走 `POST /api/assets/batch { action: "archive", value }`，多选栏 / 右键菜单里：普通列表只有“归档”，显示了归档照片的列表两种都有（`BarContext` 的 `withArchived`），归档页只有“取消归档”。
- 永久删除只能删已经在回收站里的条目（`deleteAssetsPermanently`，先删 R2 再删 D1；除了 `asset_files` 里的文件，还按当前版本号删掉派生文件的 key，任务失败时写下的文件没有记录）。D1 的 `meta.changes` 会把级联删除的行也算进去，不能拿它当计数。
- 批量下载（`src/downloads.ts` + `src/zip.ts`）：zip 只存储不压缩，CRC32 由容器在处理时算好并存在 `asset_files.crc32`，Worker 只转发字节，`Content-Length` 也能事先算准；需要时自动使用 ZIP64。`test-node/zip.test.ts` 用 python zipfile 和 `unzip -t` 校验输出。
- 前端：`library/` 下是多选（勾选框 / 长按 / Shift 点击；没有悬停的设备上，不在多选时勾选框不可点（`pointer-events-none`），否则点照片左上角会误进多选）、操作栏（`SelectionBar`：选择期间盖在顶栏上、同样的高度，不显示顶栏；直接放收藏 / 加入相册 / 删除，归档、移动、加入主题、时间和地点、拼接 / 切割、下载等收进“更多”菜单（`openMenuAt`），归档页的“取消归档”直接放在栏上；手机上只显示图标）、通用列表网格；查看器通过 `ViewerNav` 接入不同数据源（时间线按月，列表按已加载的页）。
- 幻灯片（`apps/web/src/viewer/Slideshow.tsx`）：文件夹 / 相册页头的“幻灯片”按钮，和网格共用分页查询。顺序播放快到末尾才加载下一页，随机播放逐页加载全部（最多 200 页，一次一个请求，出错即停）；每张只请求一次预览，间隔最短 3 秒；视频跳过。
- 界面流程测试：`node scripts/perf/library-ui.mjs <截图目录>`。大列表压力测试：`node scripts/perf/library-stress.mjs <截图目录> <列表路径>...`（一直滚到底，记录 DOM 节点数、JS 堆和长任务）。

## 连拍与照片类型

- `assets.burst_id`：Apple 的 `BurstUUID`，或者 `groupBurst()`（`src/process.ts`）按拍摄间隔推断的组（`t:` 前缀）。推断条件是同一台相机、同样尺寸、间隔在 (0, 500ms] 以内，所以只有带亚秒时间的照片才会被分组。后处理的照片会把两边已有的推断组合并。
- 时间线把一组连拍折叠成一张封面（收藏的优先，否则最早的一张），条目的第 9 项是整组的 id。按月张数也按组计算。格子点开进入 `/bursts/:id`（`GET /api/bursts/:id/assets`），选择、右键菜单、按天全选、Shift 范围选择都作用于整组。其他列表（文件夹、相册、搜索）不折叠。相似照片组同样折叠（第 10 项是 stack_id，点击原地展开，见“时间线与查看器”），一个 stack 可以包含多个连拍，成员接口平铺列出。
- `assets.traits` 位标志（`TRAIT`）：1 全景（全景投影标签，或者相机拍的、长宽比 ≥ 2）、2 长曝光（曝光 ≥ 1 秒）、4 人像（景深图 / 人像遮罩的标签）、8 RAW（有 raw 附件）。都在 process 任务里识别，没有额外的容器调用。搜索页按 `type` 参数筛选。
- 类型筛选：`ASSET_TYPES`（shared）= 照片 / 视频 / Live Photo（`assets.kind`）+ 连拍 / 全景 / 长曝光 / 人像 / RAW，服务端的条件统一由 `typeCondition()`（`src/library.ts`）生成。文件夹和相册页头下有横向的筛选条（`library/TypeFilter.tsx`，单选，再点一次取消），记在地址的 `?type=` 里（`listSearch`），列表、幻灯片、拖动条都按筛选后的结果；不认识的值当作没有筛选。

## 元数据编辑与搜索

- `PATCH /api/assets/:id`：拍摄时间（拍摄地本地时间 + 时区偏移）、位置、描述、旋转、裁切、打码。编辑过的字段会写进 `meta_locked` 位标志（1 时间 / 2 位置 / 4 描述），process 任务重新处理时不会覆盖它们。
- 批量修改走 `POST /api/assets/batch`：`set-time`（统一设成同一时刻）、`shift-time`（整体平移，在 SQL 里按各自的时区重算 `local_day`，没有拍摄时间或平移后超出范围的不改，时区未知的用浏览器时区补上）、`set-location`。同样写 `meta_locked`。每条语句 80 个 id，D1 单条语句最多 100 个参数。
- 编辑（查看器顶栏的编辑按钮，`viewer/Editor.tsx`）：旋转、裁切和打码，**只改缩略图和预览，原件不动**。保存时一次 PATCH `{ rotation, crop, mask }`，之后用底图 + CSS（打码另叠一层 canvas）显示编辑结果（`EditPreview`），等后台生成好（每 2 秒查一次、最多 30 次，换了照片、关掉查看器也照样等完）再换上新图。有任务在跑时不能编辑（底图可能还是旧的）。等待期间这张照片在查看器和格子里都盖着黑色遮罩（`library/processing.ts` 的 `markProcessing()` / `useProcessing()`，只在这台设备的内存里：列表带 ETag、后台任务不改 `library` 版本，服务端的标记会过期）。
  - 只用 `rotate` 任务重新生成缩略图和预览（1 次 derive，不重读元数据、不转码），预览按 `preview_target`（换过全尺寸预览的保持原图尺寸）生成。已经有排队中的 rotate 任务时不再新建；任务运行时读取最新的角度、裁切和版本号，发现版本已过时就丢弃结果。视频不能编辑。
  - 裁切框存在 `assets.crop_x/y/w/h`（迁移 0017，0–1 的比例，相对于旋转之后、裁切之前的整张图；都为 NULL 表示没有裁切；shared 的 `crop.ts`）。只改角度时框跟着转（`rotateBox()`），和角度一起提交时按新的角度理解；覆盖整张图的框存成 NULL。`width` / `height` 仍然是裁切之前的尺寸（加载原图、信息面板、连拍判断都用它），列表接口返回裁切后的尺寸（`timeline.ts` 的 `ITEM_COLUMNS` + `toItem()`，网格按它排版）。
  - 容器（`x-crop` 头）先缩放、旋转，再裁切预览、从裁切后的预览生成缩略图；另外把旋转之后、裁切之前的整张图缩到长边 2048 存成底图（`d/{id}/base-{rev}.webp`，role `base`），编辑界面用（没有裁切、打码时直接用预览）。底图不记在 `asset_files` 里（role 有 CHECK 约束，改它要重建整张表），只能带版本号读；rotate 任务写完后按前缀列一次 R2 删掉其他版本的底图，永久删除时随 `DERIVED_FILES` 一起删；`storage_totals` 不算它。设备端的计划带 `crop` / `mask`，有裁切或打码时多上传一个 `outputs.base`。
  - 查看器里叠在预览上的“整张图”（原图、Live 视频）用 `Framed` 按角度和裁切框摆到和预览重合、裁掉框外；人脸圈按 `cropFaceBox()` 换算，框外的不画。
  - 打码（内容感知填充 / inpainting）：笔画存在 `assets.mask`（迁移 0021，shared 的 `mask.ts`：base64url 的 uint16 数组，坐标是相对于**旋转之前**的整张图的 0–1 比例，和人脸框同一个方向，旋转、裁切都不用换算；半径是长边的比例；最多 `MASK_MAX_POINTS` 个点，前端涂抹结束时用 RDP 简化）。笔刷大小固定（屏幕上 20px 半径），没有设置；有撤销和全部清除。容器（`x-mask` 头，`apps/processor/mask.mjs`）在未旋转的预览上修复再旋转、裁切：笔画包围盒加边距（max(8, 包围盒长边的 25%)，在长边 1024 的蒙版栅格里算）得到区域，区长边缩到 ≤896（不放大），切成 512 瓦片（偏移 [0] 或 [0, d-512]，每方向最多 2 块、**总共最多 4 块**），逐块打包成 [1,4,512,512]（RGB 0–1、蒙版处置 0 + 二值蒙版通道，越界取边缘像素）喂 LaMa（固定 512 输入、weight-only int8，约 62 MB，Apache-2.0，g-ronimo/lama 的 ONNX 导出，FFT 换成 matmul；Dockerfile 固定 revision + sha256 烘焙，容器断网可用），输出按重叠区线性 feather 合并（权重和恒为 1），放大回区域尺寸、嵌进全尺寸画布，和从 1024 放大的蒙版 `ifthenelse --blend` 混合（原图在前，ICC 保留）。推理只在 ≤896² 的小图上跑，容器耗时和照片分辨率无关；指纹和人脸照样按没打码的图算。前端 `viewer/inpaint.ts` 镜像同一套几何（有一致性测试直接对比容器版），`viewer/lama.ts` 用 onnxruntime-web（WASM、单线程，页面没有 COOP/COEP）跑同一份权重：模型和 wasm 都是带 hash 的构建产物（模型由 `apps/web/scripts/fetch-lama.mjs` 构建期下载，和 Dockerfile 同一个地址与校验和；Workers Assets 单文件上限 25 MiB，62 MB 的模型切成 3 片 ≤20 MiB 的 .onnx 分片，浏览器并行下载后拼回），首次编辑时下载一次后长期缓存；涂抹过程中用毛玻璃（`viewer/frost.ts`，保留）做即时占位，停笔 350ms 后算修复预览，失败退回毛玻璃。容器在未旋转的预览上算、浏览器在旋转后的底图上算，90° 旋转下几何等价，数值有微小差异（和 CLIP 跨架构差异同量级）。有打码时同样输出底图（不打码）。容器和设备端都在结果里原样带回 `mask`，对不上（旧版镜像 / 设备端忽略了打码）时任务失败、不写入没打码的图（设备端已经上传的会删掉）。旧照片的毛玻璃预览不会自动重做，重新编辑保存后才用修复。成本：只在用户保存打码时多一次 rotate 任务里的打码步骤，最多 4 次推理（M 系列 CPU 约 1.6 秒/块，容器 1 vCPU 更慢）；带打码的 derive 放宽到 `FULL_PREVIEW_TIMEOUT_MS`（180 秒，普通图片任务是 60 秒），前端编辑等待也跟着放宽（2 秒 × 90 次）；设备的自检包含这个模型并预加载。
  - 打码盖住的脸（人脸框被盖住 `MASK_FACE_COVER` 以上，`maskCoverage()`）：`faces.masked = 1`，移出人物、`state = 3`、删掉向量，信息面板不列出，不能手动指定（`applyMaskToFaces()`，PATCH 时立即生效；扫描时 `saveFaces` 也会判断）。去掉打码后改回待识别，由每小时的 Cron 补写向量、重新归入（原来手动指定的人物不保留）。
- `assets.preview_edge` 记录预览生成时的长边，查看器据此判断是否需要叠加原图、是否已经是最高清。改大 `PREVIEW_LONG_EDGE` 后旧照片不会自动重做。
- 派生文件只有在实际文件属于 URL 里的版本时才标记为 immutable（旋转后新图生成之前，新版本号对应的仍是旧图）。
- 搜索 `GET /api/search`：FTS5 trigram，查询词 ≥3 个字符走索引，1–2 个字符退回 LIKE（已转义 `%` 和 `_`）；查询词整体作为短语传给 MATCH，避免 FTS 语法注入。索引表是 `asset_search`（迁移 0026），它的 rowid 是 `asset_search_ids.id`。读写都经过 `src/search.ts`，删改一律按 rowid 定位。不要按条目 id 过滤 FTS 表本身：FTS5 的非全文列没有索引，每次都会扫描整个索引。旧表 `assets_fts` 正是这样，处理每张照片都读一遍全库，曾经占 D1 读取的约九成。旧表这一版只是保留，不再读写；迁移和部署之间新增的那几行由迁移 0035 补进了 `asset_search`，下一个发布版本之后删除旧表。
- 界面测试：`node scripts/perf/metadata-ui.mjs <截图目录>`（可以重复运行）。

## 地图

- 底图用 OpenFreeMap（`apps/web/src/map/style.ts`，浅色 positron / 深色 dark），免费、不要 key、自动更新，不需要维护任何地图数据。浏览器直接请求它，它能看到 IP 和浏览的地图范围，看不到照片。样式 JSON 取回后把地名换成界面语言（`style.ts` 的 `NAME_FIELDS`：中文取 `name:zh-Hans`，英文取 `name:en` / `name_int`，都没有用当地文字），信息面板找地名也用这组字段。
- `src/map.ts`：只提供照片点位和列表。照片在服务端按网格聚合，格子大小由前端按视口宽度计算（约 80 像素一格），所以返回的点数大致固定（最多 1000 个）。
- 前端（`apps/web/src/map/`）：CJK 字符用系统字体在本地渲染（`localIdeographFontFamily`），不下载 CJK 字形。地图库约 1.1 MB，按需加载。
- 查看器信息面板：有位置的照片显示小地图（`map/MiniMap.tsx`，不可拖动，深色底图，换照片时复用同一个地图）和地名。地名不调用任何地理编码服务，从已经加载的瓦片的 `place` 图层里找：城镇按 city / town / village / hamlet 从大到小、各自限定距离取最近的，再加 4 km 内最近的片区，找不到就只显示经纬度。打开信息面板时 OpenFreeMap 会看到这张照片附近的瓦片坐标（和地图页同样的取舍），看不到照片。
- 界面测试：`node scripts/perf/map-ui.mjs <截图目录>`（需要联网）。

## 相同照片

- 指纹在 process 任务的那 1 次 derive 里一起算（`apps/processor/lib.mjs`），不增加容器调用：`phash`（64 位感知哈希）和 CLIP ViT-B/32 图像向量（512 个 int8，模型权重在构建镜像时下载，固定版本和校验和，容器仍然断网）。都按用户旋转之前的图像计算，rotate 任务带 `x-fingerprint: skip` 不重算。容器算失败时 `fp` 为 null，不影响任务。换模型时同时改 `MODEL_VER` 和 shared 的 `FP_MODEL_VER`。
- D1 绑定 BLOB 参数只传 `ArrayBuffer`（`blobOf()`）：线上 D1 会把 `Int8Array` / `Uint8Array` 存成逗号分隔的文本（本地模拟器不会）。修复之前写入的 `embedding` 都是这种文本，读取时兼容（`asInt8()` / `decodeClassifier()`），不需要重算。
- 指纹只存在 D1 的 `asset_fp` 里，不用 Vectorize（CLIP 向量用来复核重复照片、训练主题、按天折叠相似照片）。“相似照片”（查看器信息面板、整理里的相似照片页）已经去掉（迁移 0031 删掉了 `similar_pairs` 等表和 `asset_fp` 的 `indexed` / `similar_*` 列），不要再加回基于 Vectorize 的照片近邻。
- 重复照片（`GET /api/duplicates`）：phash 拆成 5 段（13+13+13+13+12 位）存在 `b0..b4`，距离 ≤ `DUPLICATE_MAX_HAMMING`（4）的一定有一段相同。候选对存在 `duplicate_pairs`（迁移 0016），写指纹时（`saveFingerprint` → `savePairs`）按 5 段索引查近邻（每张最多 `DUPLICATE_NEIGHBOR_MAX` 个）增量维护，只存不会变的条件（哈希距离、照片 / 视频、向量余弦）；打开页面只读候选对，再按连拍、拍摄时间、回收站、“不是重复”过滤后并查集分组，读取量和照片总数无关。部署前的指纹由第一次打开时全量补建一次（`rebuildDuplicatePairs`，最多读 `DUPLICATE_SCAN_MAX` 行，完成后写 `duplicate_pairs_state`；增量维护失败时删掉这一行，下次打开再补）。视频和照片不互比，同一组连拍不算重复。phash 只看 32×32 的明暗，同一场景连拍的几张也会落在距离以内，所以还要：两张都有相机 EXIF 时拍摄时间相差 ≤ `DUPLICATE_SAME_CAPTURE_MS`（整刻钟的差算时区丢失，改过时间的不比），两张都有向量时余弦 ≥ `DUPLICATE_MIN_COSINE`（在写候选对时判断，全量补建时最多读 `DUPLICATE_EMBED_MAX` 张的向量）。
- “不是重复”：`duplicate_ignores`（a < b 的照片对，随条目级联删除），`POST /api/duplicates/ignore` / `unignore`（`{ ids, pivot? }`，最多 `DUPLICATE_IGNORE_MAX` 张；有 pivot 时只记它和其他每一张）。前端点开一组进入 `routes/DuplicateCompare.tsx`：几张叠在同一位置，←/→ / 数字键 / 滑动切换，点击放大且切换时保持位置，↑/↓ 换组；当前照片下方显示尺寸、大小、格式、拍摄时间、文件名和所在文件夹的路径（`GET /assets/:id` 的 `folder_path`，前 24 张 + 当前这张各请求一次，和查看器共用缓存）。
- 主题（`smart_sets` / `smart_set_examples` / `smart_set_suggestions`，后端在 `src/similar.ts`，前端 `routes/SmartSetPages.tsx`）：按被摄内容浏览（狗、汽车…）。每个主题是 CLIP 向量上的逻辑回归分类器（`src/smartset-model.ts`，正例、反例加上全库随机抽的 `SMART_SET_BACKGROUND` 张背景，固定步数，权重存在 `smart_sets.weights`），分数 p 在 0–1。**分类器只负责建议**，照片放进哪个相册由用户在“结果”里手动挑，所以样本保持小规模（最多 `SMART_SET_MAX_EXAMPLES` 个）。
  - 页面三个标签：样本（正例 / 反例混在一个网格里，反例压暗，角上 ✓ / ✕，矛盾的再加警告标记，`Page.marks` → `Tile` 的 `TileMarks`；选中后设为正例 / 反例 / 移出样本）、判断（建议，默认分类器最拿不准的在前（分数最接近“标准”档），多选“是 / 否”或 `SmartSetReview` 逐张 Y / N）、结果（`GET /assets`：正例 + 分数达到灵敏度的建议，按拍摄时间，可以排除已在某个相册里的，多选后加入相册或“不属于这个主题”）。其他页面的“加入主题”可以选正例或反例。
  - 标记样本（`POST /api/smart-sets/:id/examples`，label 1 / -1 / 0 移出）只写 D1、更新 `labels_changed_at`，不重新训练；界面提示“更新”。用户点了就 `POST /refresh`，否则每小时的 Cron 自动更新（`refreshStaleSmartSets`：标记停止变化 `SMART_SET_CRON_QUIET_MS` 之后、有正例的，每次最多 `SMART_SET_CRON_BATCH` 个，熔断时跳过；没变化的主题不重跑）。更新的过程：训练 + 直接扫描 D1 全库（不用 Vectorize），p ≥ `SMART_SET_SUGGEST_FLOOR` 的保留前 `SMART_SET_SUGGESTION_MAX` 条（用 `json_each` 一条语句写一大批）。同一主题同时只跑一次（`refreshing_until` 锁，过期自动失效）。5 万张时每次约 5 万行 D1 读取、最坏约 8 万行写入。
  - 质量：正例、反例都至少 `SMART_SET_CV_MIN` 张时做 `SMART_SET_CV_FOLDS` 折交叉验证（6 次训练，最坏约 1 秒 CPU），每档灵敏度的“认出正例 / 排除反例”比例存在 `smart_sets.metrics`；每张样本的分数（`smart_set_examples.score`，交叉验证时是没见过它的模型打的分，手动加入时先用当前模型打一次）和标签矛盾的（`SMART_SET_CONFLICT`）在样本里标出来。标记时正好在建议里的照片记下当时的分数（`review_score`），算每档的实测准确率。`train` 列已经不用（新写入的都是 1），留着只因为旧代码还在读；迁移 0015 清空了改版之前的主题。
  - 范围（`smart_sets.folders`，迁移 0023：JSON 的文件夹 id 数组，最多 `SMART_SET_MAX_FOLDERS` 个，NULL 是整个资料库）：`PATCH /api/smart-sets/:id { folders }`，只留还存在的文件夹，改了就立即更新一次。每次读取时用递归 CTE 展开成整棵子树（`scopeOf()`，不和条目相关），新建的子文件夹、移进来的文件夹都算。更新时只给范围里的照片打分（样本不论在哪都用来训练，背景仍从全库抽）；新照片只在范围里才打分；建议、结果、各档张数在读取时也按范围过滤（正例也是，`in_scope`），所以移出范围的照片不用等下次更新。前端：主题页头下的“范围”行 + `FolderScopePicker`（`library/Pickers.tsx`）。
  - 灵敏度（`SMART_SET_SENSITIVITY`）只是按分数筛选，不重新训练。新照片处理完后用每个训练过的主题（最多 `SMART_SET_MAX` 个）打一次分，够像的进建议，不读全库。
- 成本：每张照片多约 0.3–0.5 秒容器时间。

## 人物（人脸识别）

- 交互参照 iOS 相册 / Google 相册：人物就是一组同一个人的脸（`people`），名字可以为空（界面上显示“添加名字”）。
- 人脸在 process 任务的那 1 次 derive 里一起算（`apps/processor/faces.mjs`），不增加容器调用：SCRFD 检测（640 输入）+ 5 点对齐 + ArcFace 512 维向量（InsightFace buffalo_l，Immich 导出的 ONNX，固定版本和校验和；权重只允许非商业使用）。在长边 1920 的图上算，按用户旋转之前的方向，rotate 任务不重算；视频不算。每张照片的所有头像横向拼成一张 WebP（`face_scans.sprite_key`，`d/{id}/faces-{rev}.webp`），只能带版本号读（`/api/a/:id/faces?v=`），永久删除时一起删。换模型时同时改 `FACE_MODEL_VER`（processor 和 shared）。构建参数 `NANA_FACES=off`（Workers Builds 的构建变量 → `render-wrangler.mjs` 写进容器镜像的 `build_vars`；设备端是 compose 的同名变量）时镜像不带人脸模型，`lib.mjs` 的 `FACES_ENABLED` 为 false，`faces` 恒为 null（`saveFaces` 直接返回，不写任何数据、不重试）：权重只允许非商业使用，给不能接受的部署者用。
- 表：`faces`（框、`px`、置信度、清晰度、向量、`person_id`、`assigned` 0 无 / 1 自动 / 2 手动、`state` 0 待识别 / 1 推迟 / 2 完成 / 3 不参与、`masked` 被打码盖住）、`face_scans`（每张照片一行，没有脸也有，表示扫描过；同一模型扫描过的重新处理时保留，不覆盖用户的修改）、`face_rejects`（“这不是 X”）。
- 归入人物（`src/people.ts` 的 `recognizeFace`，类似 DBSCAN）：Vectorize `FACE_INDEX`（`nana-faces`，只存 face_id 和向量，结果一律用 D1 过滤）查最像的 `FACE_MATCH_TOP_K` 张，余弦 ≥ `FACE_MATCH_MIN` 算像；自己加上像的 ≥ `FACE_CORE_MIN` 张是核心：附近有人物就归入，没有就新建未命名人物，并把附近没有人物的脸一起归进来。旧人物按相似度累加投票；“整理人物”确认过 `face_anchors` 的人物只让锚点投票和凑核心，附近涉及这种人物时改成每个人物最像的 `FACE_MATCH_VOTE_TOP_K` 个邻居的平均分竞争，前两名差距不足 `FACE_MATCH_MARGIN` 就推迟，不强行归类。否认过的人物里的脸不算附近的脸。不是核心、附近也没人物的推迟，`FACE_DEFER_MS` 后由每小时 Cron 再看一次（`recognizePendingFaces`，每次最多 `FACE_CRON_BATCH`，同时补写没进索引的向量、删掉空的未命名人物，熔断时跳过；维数不对的向量改成不参与，一张脸出错只跳过它、连续 3 次出错就停到下一小时，不会卡在同一批上）。太小（`FACE_MIN_PX`）或置信度低（`FACE_MIN_SCORE`）的脸只记录不归入。手动指定（assigned = 2）和 `face_rejects` 永远优先，自动处理不会改掉。“这不是 X”（`/people/:id/remove`、`/faces/:id/reject`）之后脸改回待识别（assigned = 0），当场重新识别最多 `FACE_REJECT_RECOGNIZE_MAX` 张（熔断时跳过），其余由 Cron 处理，不会归回 X，通常归到本来该是的那个人（迁移 0022 把以前移出来的脸也改回待识别）。并发处理可能把同一个人建成两个人物，靠用户合并。
- 接口：`GET /api/people`（未命名的至少 `PEOPLE_MIN_ASSETS` 张才列出；个人收藏在前）、`/people/:id`、`/people/:id/assets`（和相册一样分页、`?type=`、每月张数）、`PATCH /people/:id`（名字重复返回 409 `name taken` + 对方 id，前端问要不要合并；封面用 `coverFaceId` 或 `coverAssetId` 指定，`null` 恢复自动挑选：手动确认过的、最大最清楚的脸）、`/people/:id/merge`、`POST /people/hidden { ids, hidden }`（人物列表的“选择”批量隐藏 / 取消隐藏，每次最多 90 个）、`/people/:id/remove`（“这不是 X”，同时记 reject）、`/people/:id/reassign`（“这是其他人物”：`{ assetIds, personId | name }`，算手动指定，同时记 reject）、`/people/:id/review`（“确认更多照片”：用最多 `FACE_REVIEW_SEEDS` 张脸查 Vectorize，只在打开时请求）、`GET /assets/:id/faces`、`POST /faces/:id/assign | reject`。`GET /api/folders/:id/people`（文件夹页顶部的人物条，`people/FolderPeople.tsx`：只看本文件夹、不含子文件夹，一次请求；不列隐藏的，未命名的按全库张数过 `PEOPLE_MIN_ASSETS`，最多 40 个，count 是本文件夹里的张数；点头像按人物筛选，记在地址的 `?person=`（`folderSearch`），照片走 `GET /api/folders/:id/people/:personId/assets`（单独的路径，ETag 带 `people` 版本），筛选时多选栏 / 右键菜单和人物页一样（“这不是 X”“这是其他人物…”），直接改认错的脸；右键头像打开人物页）。列表、详情、照片和文件夹人物（含按人物筛选的照片）这几个 GET 带 ETag（`library` + `people` 版本），其余不带。
- 前端：`routes/PeoplePages.tsx`（`/people`、`/people/:id`；人物页选中照片后只有“这不是 X”和“这是其他人物…”，右键菜单另有“设为人物封面”）、`people/`（头像 `FaceAvatar` 用 `<img loading="lazy">` 平移拼图、按照片旋转角度转过来；`PersonPicker`；`ReviewDialog` 一次一张、Y / N）、查看器信息面板的“人物”（点脸：查看、设为封面、添加名字、改成其他人、这不是 X）；人物页照片的右键菜单有“设为人物封面”。从人物页打开查看器时（`Viewer` 的 `personId`），照片上用圆圈标出归为这个人物的脸（`FaceRings`，复用 `GET /assets/:id/faces` 的查询，框按 `rotateFaceBox()` 换算到预览的角度；沉浸模式下隐藏）。
- 隐私：人脸向量和人名只在 D1 / Vectorize 里，不调用任何外部服务；日志里不记人名。
- 成本：每张照片多约 0.3 秒 + 每张脸约 0.1–0.2 秒容器时间；每张脸 1 次 Vectorize 查询。5 万张照片约 5–10 万张脸，Vectorize 费用很低。本地没有 Vectorize：只记录人脸，不归入。

## 存储空间

- 统计数据页（`/stats`）已经删掉：全量统计每次要扫几遍整个 `assets` / `asset_files`（实测每张照片约 18 行读取，30 万张时一次约 500 万行），不要再加回需要扫全库的统计页面或每天的全库统计 Cron。迁移 0020 的 `library_stats` 表和 `assets_size` 索引已经不用，下一个版本删除。
- 侧边栏底部 / 资料库首页（移动端）的存储空间（`library/StorageMeter.tsx`）走轻量的 `GET /api/stats/summary`：只读 `storage_totals` 一行（迁移 0013 的触发器维护：`asset_files` 全部文件（包括缩略图、预览、回收站）的字节数 + 处理好的照片（含 Live Photo）/ 视频数），不扫表，不查 UsageGuard。打开应用时请求一次，之后只随 `invalidateLibrary()` 刷新（上传期间最多每 30 秒一次），不轮询。

## 界面设计

- 颜色、尺寸都是 `apps/web/src/styles.css` 里的 token（`bg-bg`、`bg-card`、`text-muted`、`bg-accent`、`text-accent-fg` …），组件里不直接写色值。`@theme inline` 让 `.theme-dark` 子树（查看器）可以强制深色。
- 布局尺寸变量：`--header-h`、`--sidebar-w`（md 以上的侧边栏）、`--tabbar-h`（移动端底部标签）。固定定位的东西（地图页、时间线拖动条、多选操作栏）都按这些变量避让。这三个变量已经包含安全区（刘海 / Home 指示条），其他贴边的元素用 `--safe-top/bottom/left/right`，不直接写 `env()`。
- 导航：搜索框只有一个：桌面在顶栏（`SearchBox`，输入就跳到 `/search?q=`），移动端顶栏没有，放在探索页里（`md:hidden`）。侧边栏的“探索”小标题就是探索页（`/search`）的入口，下面是人物、主题（`/smart-sets`）、地图；移动端底部标签是 照片 / 相册 / 探索 / 文件夹 / 资料库：“探索”在 `/search`、`/people`、`/smart-sets`、`/map` 下都高亮（移动端的地图从探索页进入）；“资料库”在收藏、归档、回收站和整理的几页（`/organize`、`/duplicates`、`/compress`）下高亮，面包屑“探索 › 主题”；“文件夹”在所有 `/folders/*` 下高亮。资料库首页（`routes/LibraryHome.tsx`）只放别处没有的入口：收藏、归档、回收站、整理的两项和存储空间（文件夹有自己的标签，人物在探索页里，不重复放）。
- 探索页（`routes/SearchPage.tsx`）：没有搜索词和筛选时是入口页：人物、主题卡片（`SmartSetStrip`，不用 `ul li`，见下面的脚本钩子）、地图、按类型。重复照片在“整理”里。有搜索词或筛选时显示结果。
- 设置（`apps/web/src/routes/settings/`）：`SettingsLayout` 外壳 + 分页（概览 / 后台处理 / 成本防护）。分页之间切换只淡入淡出（`ui/motion.ts`），不从右推入。语言是下拉框。lg 以上左侧是分页导航；窄屏时概览页就是目录，分页标题旁有返回按钮（`SettingsHeader`）。概览只在打开和点“刷新”时请求，不自动刷新。
- 外观（跟随系统 / 浅色 / 深色）是这台设备的偏好，存在 localStorage（`ui/theme.ts`），由 `<html data-theme>` 生效；`public/theme.js` 在渲染前同步套用（CSP 不允许内联脚本），`dark:` 变体也跟着它走。新增深色相关的样式时，`styles.css` 里两处深色变量都要改。“关于”的版本号由 `vite.config.ts` 注入（`WORKERS_CI_COMMIT_SHA`，本地读 git）。
- PWA：`public/manifest.webmanifest` + `index.html` 里的 iOS meta。manifest 也要鉴权，所以 `<link rel="manifest">` 必须带 `crossorigin="use-credentials"`。没有 Service Worker（不在浏览器里缓存任何照片）。列表数据（时间线的每月张数和最新 6 个月、相册列表、文件夹详情、分页列表的第一页、存储空间）存进 IndexedDB（`library/persist.ts`），打开应用时先恢复再渲染、挂载后照常在后台重新请求（ETag，没变回 304）；只存 JSON、不存照片字节（这些响应本来就以 `private, no-cache` 在 HTTP 缓存里），换部署版本或超过 7 天丢弃。新增要恢复的查询时改它的白名单，注意上限。全屏深色界面用 `ui/themeColor.ts` 的 `useThemeColor()` 临时改状态栏颜色；断网 / 登录过期由 `ConnectionBanner` 提示并提供重新加载（独立窗口里没有刷新按钮）。独立窗口里有自己的下拉刷新（`ui/PullToRefresh.tsx`，系统的下拉刷新被 `overscroll-behavior: none` 关掉了）：页面在顶部时下拉过阈值松手，`invalidateQueries()` 重新请求当前页面的数据（连接已中断时整页重新加载）；固定定位的东西（查看器、弹窗、地图、拖动条）、touch-action: none 和没滚到顶的滚动区域里不触发，刷新期间不接受新的下拉。图标由 `favicon.svg` 的图案渲染而来，改图标时一起更新几张 PNG。
- 加载态：首次加载时照片网格（`LibraryList`）、时间线、相册列表、根目录的子文件夹、人物列表显示骨架屏（`ui/Skeleton.tsx`，纯 CSS 块，`.skeleton` 延迟 150ms 淡入，缓存命中时不闪；照片网格复用 `.scrub-placeholder` 的格子图案）。启动画面是 `index.html` 里 `#root` 外的 `#splash`（内联 Logo + 进度条，`.app-splash`），独立窗口里立即显示、普通标签页延迟 300ms，`Layout` 第一次渲染后由 `ui/splash.ts` 的 `hideSplash()` 淡出移除。
- 图标只用 `apps/web/src/ui/icons.tsx` 里的内联 SVG（Live Photo 一律用和 iOS 一样的 `IconLive`，不写“LIVE”文字），不用 emoji 或 Unicode 符号，也不引入图标库或 Web 字体（CSP 只允许 `'self'`，地图底图除外）。
- 需要确认的操作（删除、永久删除等）用 `apps/web/src/ui/confirm.tsx` 的 `confirmDialog()`（`[role="alertdialog"]`，能叠在查看器上），输入名称用 `promptDialog()`，报错用 `alertDialog()`，不用原生 `confirm()` / `prompt()` / `alert()`。
- 多语言（简体中文 / English，`apps/web/src/i18n/`）：界面文案一律写进 `zh-CN.ts`（源语言）和 `en.ts`，代码里用 `t.xxx` / `t.xxx(n)`，不在组件里写死文案；`en.ts` 声明成 `Messages`，少一条或参数不对都过不了类型检查。带数字的文案写成函数，英文单复数在函数里处理；数字用 `fmtNumber()`，不用 `toLocaleString()`。语言是这台设备的偏好（localStorage `nana:lang`，默认按浏览器语言），加载时确定一次，切换时重新加载页面，所以 `t` 是普通的模块级值，非组件代码也能用。被 Web Worker 导入的文件（如 `upload/read.ts`）不引用 `t`，错误由主线程翻译。`pnpm check:i18n --strict`（CI 里会跑）按语法树检查，`apps/web/src` 里除了 `i18n/` 和测试文件，字符串、模板和 JSX 文本都不能出现中文（注释不算）。`scripts/perf/*.mjs` 靠中文文案定位元素，所以都先把 `nana:lang` 设成 `zh-CN`。
- 服务端的错误码保持英文（`{ error: "..." }`），前端 `api.ts` 按 `t.api.codes` 把它翻译后放进 `ApiError.message`（原始错误码在 `code`）；界面上显示错误一律用 `errorText()`，不要 `String(error)`。新增错误码时在两个语言文件的 `api.codes` 里各补一条。动效类（查看器进出 / 切换、弹窗 `sheet-in`、菜单 `menu-in`、多选栏 `bar-in`、信息面板 `panel-in` …）在 `styles.css` 末尾，只动 opacity / transform，系统开启“减少动态效果”时全部关闭（新增动效类时加进那个媒体查询）。
- 页面切换用 View Transitions（`ui/motion.ts`，路由的 `defaultViewTransition`）：进入下一层从右推入，后退 / 回上一层反向，顶层页面之间淡入淡出；只改地址参数（查看器 `?a=`、筛选 `?type=`）不做动画。浏览器不支持带类型的 View Transition 时整个关掉。顶栏、侧边栏、底部标签有 `view-transition-name`，不跟着页面动；新增顶层页面时加进 `TOP`。
- `scripts/perf/*.mjs` 依赖这些钩子，改界面时要保留：格子是 `div.group`，里面最后一个按钮是 `aria-label="选择"` 的勾选框；查看器是 `[role="dialog"]`，信息面板是其中的 `aside`；相册 / 文件夹卡片是 `ul li a` 加 `div.truncate` 名称；多选栏直接放的按钮文字（加入相册、删除 …）必须是页面上第一个以该文字开头的按钮，“更多”按钮是 `[role="toolbar"] button[aria-label="更多操作"]`，菜单里的项在 `[role="menu"]` 里。


## 部署

- 只有一个 Worker，配置在 `apps/worker/wrangler.jsonc`（根目录没有 wrangler 配置，这是有意的）。Workers Builds 的根目录设为 `apps/worker`，命令先 `cd ../..` 回到仓库根目录。
- 推送到 `main` 后由 Cloudflare Workers Builds 自动部署：`pnpm run ci`（成本规则 + 类型检查 + 全部测试 + 前端构建）通过后，再运行 `pnpm run deploy`（生成部署配置 → D1 迁移 → `wrangler deploy`）。一次性配置见 `docs/deploy.md`（`pnpm run setup`）。
- 开源项目，别人 fork 后部署。`wrangler.jsonc` 是模板，**不写任何部署者的信息**（域名、资源 ID）：`scripts/render-wrangler.mjs` 在部署时用构建变量 `NANA_DOMAIN` 和按名字查到的 D1 / KV ID 生成 `wrangler.deploy.json`（不进仓库），迁移和部署都用 `-c wrangler.deploy.json`。部署者的 fork 和上游保持零差异，靠 Sync fork 更新，所以不要加需要部署者改仓库文件才能用的配置。新增资源（新的 Vectorize 索引、队列等）时，同时改 `scripts/setup.mjs`（创建）、`render-wrangler.mjs`（能查的话提前报缺失）和 `CHANGELOG.md`（写明要重新运行 `pnpm run setup`）。新增必需的 secret 同理。
- 身份信息（`ACCESS_TEAM_DOMAIN`、`ACCESS_AUD`、`OWNER_EMAIL`）是 Worker secret，不写进仓库。
- **迁移会在新代码部署之前执行**，所以每个迁移都必须兼容当前线上的旧代码：只能加表、加列、加索引；要删除或改名旧代码还在用的列时，分两次部署。部署者可能一次跳过很多版本，所以删列的迁移至少隔一个发布版本（tag），并写进 `CHANGELOG.md`。

## 开发

```bash
pnpm install
cd apps/worker
cp .dev.vars.example .dev.vars   # 本地的身份配置
npx wrangler d1 migrations apply nana-db --local
npx wrangler dev          # 本地模拟，不要用 --remote
pnpm test
pnpm check:cost-rules     # 在仓库根目录运行
```

端到端测试（需要 Docker，`wrangler dev` 会在本地构建并运行容器）：

```bash
cd apps/web && npx vite build          # wrangler 的 assets 目录需要存在
cd apps/worker && npx wrangler dev     # 另开一个终端
node scripts/e2e-upload.mjs            # 在仓库根目录运行
cd apps/processor && sh test/smoke.sh  # 只测容器
cd apps/device && NANA_SITE=http://host.docker.internal:8787 docker compose -p nana-device-e2e up -d --build   # 设备端代替容器，再跑一次 e2e
```

前端开发：在 `.dev.vars` 里设 `APP_ORIGIN=http://localhost:5173`，然后在 `apps/web` 下运行 `npx vite`（`/api` 会代理到 8787）。
