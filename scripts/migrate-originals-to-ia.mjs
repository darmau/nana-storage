#!/usr/bin/env node
// 把存量普通照片（kind = photo）的原件（original + raw）从 o/ 前缀迁到 oa/ 前缀，
// 之后给 oa/ 配 R2 生命周期规则即可自动转 Infrequent Access（见 CLAUDE.md「上传与处理流程」）。
// 视频和 Live Photo 的原件不动。可重复运行：已迁移的（oa/）不会再被选中。
//
// 流程（每批）：D1 查一批还在 o/ 下的普通照片原件 → R2 服务端 CopyObject 到 oa/（字节不经过本机）
//   → 校验新对象大小 → 条件 UPDATE D1（r2_key 没变过才换）→ 删旧对象。
//   期间被压缩 / 删除等并发改动的行不会更新，新复制的那份会删掉，下次重跑再处理。
//
// 用法：
//   node scripts/migrate-originals-to-ia.mjs                 # 干跑，只统计要迁移多少
//   node scripts/migrate-originals-to-ia.mjs --apply         # 实际迁移
//   node scripts/migrate-originals-to-ia.mjs --apply --limit 500 --batch 50
//
// 需要：
//   - wrangler 已登录（npx wrangler login），用于执行 D1 查询和更新；
//   - R2 API 令牌（对象读写，只给 nana-photos 桶），从环境变量读：
//       R2_ACCESS_KEY_ID / R2_SECRET_ACCESS_KEY
//     也可以写进 scripts/r2.local（每行 KEY=VALUE，*.local 已被 .gitignore 忽略，不会提交），
//     脚本启动时自动加载；环境变量优先。CLOUDFLARE_ACCOUNT_ID 不给时从 wrangler whoami 取。
//   创建：Cloudflare 后台 › R2 › 管理 API 令牌。
//
// 成本：每个文件一次 CopyObject（A 类）+ 一次 DeleteObject（免费）和一次 HEAD（B 类），无流量费。
// 注意：如果 oa/ 已经配了转 IA 的生命周期规则，复制进去的对象也按上传时间计时；
//   IA 有 30 天最低存储期，刚迁移就删除旧对象没有额外费用，但之后 30 天内再删新对象会按剩余天数收费。
import { spawnSync } from "node:child_process";
import { createHash, createHmac } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

// 本地凭据文件 scripts/r2.local（KEY=VALUE，*.local 已被 .gitignore 忽略）；环境变量优先。
try {
	for (const line of readFileSync(new URL("./r2.local", import.meta.url), "utf8").split("\n")) {
		const m = /^\s*([A-Z0-9_]+)\s*=\s*(\S+)\s*$/.exec(line);
		if (m && !(m[1] in process.env)) process.env[m[1]] = m[2];
	}
} catch {
	// 没有本地文件就只靠环境变量
}

const APPLY = process.argv.includes("--apply");
const argOf = (name, def) => {
	const i = process.argv.indexOf(name);
	return i >= 0 ? process.argv[i + 1] : def;
};
const LIMIT = Number(argOf("--limit", "0")); // 0 = 不限
const BATCH = Number(argOf("--batch", "200"));
const DB = argOf("--db", "nana-db");
const BUCKET = argOf("--bucket", "nana-photos");
const CONCURRENCY = Number(argOf("--concurrency", "8"));
const COPY_MAX_BYTES = 5 * 1024 ** 3; // S3 CopyObject 单对象上限，超过的跳过（普通照片原件不会这么大）

const workerDir = fileURLToPath(new URL("../apps/worker/", import.meta.url));
const accessKey = process.env.R2_ACCESS_KEY_ID;
const secretKey = process.env.R2_SECRET_ACCESS_KEY;
const fail = (msg) => {
	console.error(`\n✘ ${msg}`);
	process.exit(1);
};
if (APPLY && (!accessKey || !secretKey)) fail("需要 R2_ACCESS_KEY_ID / R2_SECRET_ACCESS_KEY 环境变量（R2 API 令牌，对象读写）。");

function accountId() {
	if (process.env.CLOUDFLARE_ACCOUNT_ID) return process.env.CLOUDFLARE_ACCOUNT_ID;
	const r = spawnSync("npx", ["wrangler", "whoami", "--json"], { cwd: workerDir, encoding: "utf8" });
	if (r.status !== 0) fail(`wrangler whoami 失败：${r.stdout}${r.stderr}`);
	const who = JSON.parse(r.stdout.slice(r.stdout.search(/[{[]/)));
	if (!who.accounts?.length) fail("wrangler 未登录，先运行 npx wrangler login。");
	return who.accounts[0].id;
}

/** 用 wrangler 在远程 D1 上执行 SQL（可以多条，分号隔开），返回每条语句的结果数组。 */
function d1(sql) {
	const args = ["wrangler", "d1", "execute", DB, "--remote", "--json", "--command", sql];
	if (existsSync(new URL("../apps/worker/wrangler.deploy.json", import.meta.url))) args.push("-c", "wrangler.deploy.json");
	const r = spawnSync("npx", args, { cwd: workerDir, encoding: "utf8", maxBuffer: 64 * 1024 ** 2 });
	if (r.status !== 0) fail(`D1 执行失败：${r.stdout}${r.stderr}`);
	const out = r.stdout.slice(r.stdout.search(/[{[]/));
	return JSON.parse(out);
}

// ---- R2 S3 兼容 API（SigV4 签名；CopyObject 是服务端复制，字节不经过本机） ----

const sha256hex = (s) => createHash("sha256").update(s).digest("hex");
const hmac = (key, data) => createHmac("sha256", key).update(data).digest();
const encodeKey = (key) => key.split("/").map(encodeURIComponent).join("/");

async function r2(account, method, key, copySource) {
	const host = `${account}.r2.cloudflarestorage.com`;
	const path = `/${BUCKET}/${encodeKey(key)}`;
	const amzDate = new Date().toISOString().replace(/[:-]|\.\d{3}/g, "");
	const scope = `${amzDate.slice(0, 8)}/auto/s3/aws4_request`;
	const headers = { host, "x-amz-content-sha256": "UNSIGNED-PAYLOAD", "x-amz-date": amzDate };
	if (copySource) {
		headers["x-amz-copy-source"] = `/${BUCKET}/${encodeKey(copySource)}`;
		headers["x-amz-storage-class"] = "STANDARD";
	}
	const names = Object.keys(headers).sort();
	const canonical = [method, path, "", names.map((n) => `${n}:${headers[n]}\n`).join(""), names.join(";"), "UNSIGNED-PAYLOAD"].join("\n");
	const toSign = ["AWS4-HMAC-SHA256", amzDate, scope, sha256hex(canonical)].join("\n");
	const kSigning = hmac(hmac(hmac(hmac(`AWS4${secretKey}`, scope.slice(0, 8)), "auto"), "s3"), "aws4_request");
	const signature = createHmac("sha256", kSigning).update(toSign).digest("hex");
	headers.Authorization = `AWS4-HMAC-SHA256 Credential=${accessKey}/${scope}, SignedHeaders=${names.join(";")}, Signature=${signature}`;
	const res = await fetch(`https://${host}${path}`, { method, headers });
	if (!res.ok) throw new Error(`R2 ${method} ${key} → ${res.status} ${(await res.text()).slice(0, 200)}`);
	return res;
}

/** 简单并发池。 */
async function each(items, fn) {
	let i = 0;
	const workers = Array.from({ length: Math.min(CONCURRENCY, items.length) }, async () => {
		while (i < items.length) await fn(items[i++]);
	});
	await Promise.all(workers);
}

// id / key 都是系统生成的（ULID 和固定前缀），严格校验后才拼进 SQL（wrangler CLI 不支持参数绑定）。
const SAFE = /^[0-9A-Za-z/_-]+$/;
const sqlStr = (s) => {
	if (!SAFE.test(s)) throw new Error(`unsafe value: ${s}`);
	return `'${s}'`;
};
const newKeyOf = (key) => `oa/${key.slice(2)}`;

async function main() {
	console.log(`${APPLY ? "迁移" : "干跑（加 --apply 实际执行）"}：${DB} / ${BUCKET}，普通照片原件 o/ → oa/`);
	if (!APPLY) {
		// 干跑只看总量，一条统计 SQL 即可，不用逐批扫
		const row = d1(
			`SELECT COUNT(*) AS n, COALESCE(SUM(f.size), 0) AS bytes FROM asset_files f JOIN assets a ON a.id = f.asset_id
			 WHERE a.kind = 'photo' AND f.role IN ('original','raw') AND f.r2_key LIKE 'o/%'`,
		)[0].results[0];
		console.log(`\n待迁移 ${row.n} 个，共 ${(row.bytes / 1024 ** 3).toFixed(2)} GiB。`);
		console.log("确认后加 --apply 执行（可用 --limit N 先小批试跑）；之后到 R2 后台给 oa/ 前缀配生命周期规则。");
		return;
	}
	const account = accountId();
	// 总量用于进度百分比；--limit 试跑时按上限算，跑完就是 100%
	const totalRow = d1(
		`SELECT COUNT(*) AS n FROM asset_files f JOIN assets a ON a.id = f.asset_id
		 WHERE a.kind = 'photo' AND f.role IN ('original','raw') AND f.r2_key LIKE 'o/%'`,
	)[0].results[0];
	const target = LIMIT > 0 ? Math.min(totalRow.n, LIMIT) : totalRow.n;
	const startedAt = Date.now();
	const TTY = process.stdout.isTTY;
	let processed = 0;
	let cursor = "";
	let scanned = 0;
	let migrated = 0;
	let bytes = 0;
	let skipped = 0;

	const duration = (seconds) => {
		if (!Number.isFinite(seconds) || seconds <= 0) return "—";
		const h = Math.floor(seconds / 3600);
		const m = Math.ceil((seconds % 3600) / 60);
		return h ? `${h} 小时 ${m} 分` : `${m} 分`;
	};
	/** 单行刷新的进度（仅终端；重定向到文件时只留每批的日志）。 */
	const render = () => {
		if (!TTY) return;
		const rate = processed / ((Date.now() - startedAt) / 1000);
		const eta = rate > 0 ? (target - processed) / rate : Infinity;
		process.stdout.write(
			`\r\x1b[2K  ${processed}/${target}（${target ? ((processed / target) * 100).toFixed(1) : 100}%）` +
				`｜已迁移 ${migrated}｜失败 ${skipped}｜${(rate * 60).toFixed(0)} 个/分｜剩余约 ${duration(eta)}`,
		);
	};
	/** 打日志时先清掉进度行，打完再把进度画回来。 */
	const log = (msg) => {
		if (TTY) process.stdout.write("\r\x1b[2K");
		console.log(msg);
		render();
	};

	console.log(`共 ${target} 个待迁移，每批 ${BATCH} 个、并发 ${CONCURRENCY}。迁移中可随时中断，重跑会接着来。\n`);
	for (;;) {
		const left = LIMIT > 0 ? Math.min(BATCH, LIMIT - scanned) : BATCH;
		if (left <= 0) break;
		const rows = d1(
			`SELECT f.id, f.r2_key, f.size FROM asset_files f JOIN assets a ON a.id = f.asset_id
			 WHERE a.kind = 'photo' AND f.role IN ('original','raw') AND f.r2_key LIKE 'o/%' ${cursor ? `AND f.id > ${sqlStr(cursor)}` : ""}
			 ORDER BY f.id LIMIT ${left}`,
		)[0].results;
		if (!rows.length) break;
		scanned += rows.length;
		cursor = rows[rows.length - 1].id;

		const copied = [];
		await each(rows, async (row) => {
			const newKey = newKeyOf(row.r2_key);
			try {
				if (row.size > COPY_MAX_BYTES) {
					skipped++;
					log(`  跳过（超过 CopyObject 上限）：${row.r2_key} ${row.size}B`);
					return;
				}
				await r2(account, "PUT", newKey, row.r2_key);
				const head = await r2(account, "HEAD", newKey);
				if (Number(head.headers.get("content-length")) !== row.size) throw new Error("size mismatch after copy");
				copied.push(row);
			} catch (e) {
				skipped++;
				log(`  复制失败（下次重跑会再试）：${row.r2_key} ${e.message}`);
			} finally {
				processed++;
				render();
			}
		});
		if (!copied.length) continue;
		bytes += copied.reduce((a, r) => a + r.size, 0);

		// 条件 UPDATE：只有 r2_key 还是迁移前那个才换；一条语句一个文件，RETURNING 非空的就是换成的。
		const statements = copied.map(
			(r) => `UPDATE asset_files SET r2_key = ${sqlStr(newKeyOf(r.r2_key))} WHERE id = ${sqlStr(r.id)} AND r2_key = ${sqlStr(r.r2_key)} RETURNING id`,
		);
		const results = d1(statements.join(";\n"));
		const swapped = new Set(results.flatMap((r) => (r.results ?? []).map((x) => x.id)));
		const done = copied.filter((r) => swapped.has(r.id));
		// 没换成的（期间被并发改动 / 删除）：删掉新复制的那份，不留孤儿
		await each(copied.filter((r) => !swapped.has(r.id)), async (r) => {
			await r2(account, "DELETE", newKeyOf(r.r2_key)).catch(() => {});
		});
		// 换成的删旧对象；删失败只留一个不再被引用的旧对象，不影响正确性
		await each(done, async (r) => {
			try {
				await r2(account, "DELETE", r.r2_key);
			} catch (e) {
				log(`  旧对象删除失败（已不被引用，可手动清理）：${r.r2_key} ${e.message}`);
			}
		});
		migrated += done.length;
		log(`  本批完成：累计迁移 ${migrated} 个，${(bytes / 1024 ** 3).toFixed(2)} GiB（游标 ${cursor}）`);
	}
	if (TTY) process.stdout.write("\r\x1b[2K");
	console.log(`\n完成：扫描 ${scanned} 个，迁移 ${migrated} 个，共 ${(bytes / 1024 ** 3).toFixed(2)} GiB${skipped ? `，跳过 / 失败 ${skipped} 个` : ""}。`);
}

main().catch((e) => fail(e.stack ?? String(e)));
