import { DurableObject } from "cloudflare:workers";
import {
	DEFAULT_PROCESSORS,
	DEVICE_LEASE_MS,
	SLOT_LEASE_MS,
	SLOT_WAIT_MS,
	type DeviceLease,
	type UsageMetric,
	type UsageStatus,
} from "@nana/shared";

/**
 * 容器槽位：同时最多 DEFAULT_PROCESSORS 个任务在用容器，每个任务独占一个 Processor（proc-N）。
 * 拿不到槽位的调用在内存里排队等待（最多 SLOT_WAIT_MS），有槽位释放时直接唤醒，不轮询。
 * 租约存在 SQLite 里，持有者异常退出时 SLOT_LEASE_MS 后自动收回。等待用的 setTimeout
 * 只在有调用挂起时存在，不会让 DO 自己醒来。
 *
 * 设备端处理（src/device.ts）：设备的租约也记在这里（state 表的 device_*），每次认领续期 DEVICE_LEASE_MS，
 * 过期即失效，不需要任何定时器。租约有效时 gate() 告诉消费者把消息 ack 掉，并记下 device_skipped，
 * 之后由 Cron 补发（见 jobs.ts 的 requeueAfterDevice）。
 */

export const GUARD_NAME = "global";

export type SlotGrant = { ok: true; slot: number; lease: string } | { ok: false; reason: "busy" };

interface Waiter {
	resolve: (grant: SlotGrant) => void;
	timer: ReturnType<typeof setTimeout>;
}

const today = (now = Date.now()) => new Date(now).toISOString().slice(0, 10);

const USAGE_RETENTION_DAYS = 62;

export class UsageGuard extends DurableObject<Env> {
	private sql: SqlStorage;
	private waiters: Waiter[] = [];
	private wakeTimer: ReturnType<typeof setTimeout> | undefined;

	constructor(ctx: DurableObjectState, env: Env) {
		super(ctx, env);
		this.sql = ctx.storage.sql;
		this.sql.exec(`
			CREATE TABLE IF NOT EXISTS usage (day TEXT NOT NULL, metric TEXT NOT NULL, value REAL NOT NULL,
				PRIMARY KEY (day, metric));
			CREATE TABLE IF NOT EXISTS state (key TEXT PRIMARY KEY, value TEXT);
			CREATE TABLE IF NOT EXISTS slots (slot INTEGER PRIMARY KEY, lease TEXT NOT NULL, expires_at INTEGER NOT NULL);
		`);
	}

	private get(key: string): string | null {
		const row = this.sql.exec<{ value: string }>("SELECT value FROM state WHERE key = ?", key).toArray()[0];
		return row?.value ?? null;
	}

	private set(key: string, value: string | null) {
		if (value === null) this.sql.exec("DELETE FROM state WHERE key = ?", key);
		else this.sql.exec("INSERT OR REPLACE INTO state (key, value) VALUES (?, ?)", key, value);
	}

	private add(day: string, metric: UsageMetric, amount: number) {
		this.sql.exec(
			`INSERT INTO usage (day, metric, value) VALUES (?, ?, ?)
			 ON CONFLICT(day, metric) DO UPDATE SET value = value + excluded.value`,
			day,
			metric,
			amount,
		);
	}

	/** 本月（UTC 自然月）到目前为止的用量。 */
	private monthUsage(now = Date.now()): Record<UsageMetric, number> {
		const out: Record<UsageMetric, number> = { containerSeconds: 0, jobs: 0 };
		for (const r of this.sql.exec<{ metric: UsageMetric; value: number }>(
			"SELECT metric, SUM(value) AS value FROM usage WHERE day >= ? AND metric IN ('jobs', 'containerSeconds') GROUP BY metric",
			`${today(now).slice(0, 7)}-01`,
		)) {
			out[r.metric] = r.value;
		}
		return out;
	}

	private cleanup(now: number) {
		const cutoffDay = today(now - USAGE_RETENTION_DAYS * 24 * 3600 * 1000);
		this.sql.exec("DELETE FROM usage WHERE day < ?", cutoffDay);
	}

	// ---- 容器槽位

	private busySlots(now: number): Set<number> {
		this.sql.exec("DELETE FROM slots WHERE expires_at < ?", now);
		return new Set(this.sql.exec<{ slot: number }>("SELECT slot FROM slots").toArray().map((r) => r.slot));
	}

	/** 同步完成“找空槽 + 写租约”，中间没有 await，不会把同一个槽给两个人。 */
	private grant(): SlotGrant | null {
		const now = Date.now();
		const busy = this.busySlots(now);
		for (let slot = 0; slot < DEFAULT_PROCESSORS; slot++) {
			if (busy.has(slot)) continue;
			const lease = crypto.randomUUID();
			this.sql.exec("INSERT INTO slots (slot, lease, expires_at) VALUES (?, ?, ?)", slot, lease, now + SLOT_LEASE_MS);
			return { ok: true, slot, lease };
		}
		return null;
	}

	/** 按先来后到把空出来的槽位交给等待者。 */
	private pump() {
		if (!this.waiters.length) return;
		while (this.waiters.length) {
			const grant = this.grant();
			if (!grant) break;
			const w = this.waiters.shift()!;
			clearTimeout(w.timer);
			w.resolve(grant);
		}
		this.scheduleWake();
	}

	/** 还有人在等时，在最早的租约到期时再看一次（收回异常退出者的槽位）。 */
	private scheduleWake() {
		if (this.wakeTimer !== undefined) clearTimeout(this.wakeTimer);
		this.wakeTimer = undefined;
		if (!this.waiters.length) return;
		const next = this.sql.exec<{ t: number | null }>("SELECT MIN(expires_at) AS t FROM slots").one().t;
		if (next === null) return;
		this.wakeTimer = setTimeout(() => this.pump(), Math.max(1000, next - Date.now() + 100));
	}

	/**
	 * 处理任务之前先拿一个容器槽位，返回的 slot 就是要用的 Processor 编号。
	 * 用完必须 releaseSlot()。没有空位时最多等 waitMs，超时返回 busy。
	 */
	async acquireSlot(waitMs: number): Promise<SlotGrant> {
		if (!this.waiters.length) {
			const grant = this.grant();
			if (grant) return grant;
		}
		const wait = Math.min(Math.max(waitMs, 0), SLOT_WAIT_MS);
		return new Promise<SlotGrant>((resolve) => {
			const waiter: Waiter = {
				resolve,
				timer: setTimeout(() => {
					this.waiters = this.waiters.filter((w) => w !== waiter);
					this.scheduleWake();
					resolve({ ok: false, reason: "busy" });
				}, wait),
			};
			this.waiters.push(waiter);
			this.scheduleWake();
		});
	}

	async releaseSlot(lease: string) {
		this.sql.exec("DELETE FROM slots WHERE lease = ?", lease);
		this.pump();
	}

	async status(): Promise<UsageStatus> {
		const now = Date.now();
		const month = this.monthUsage(now);
		return {
			month,
			busySlots: this.busySlots(Date.now()).size,
			device: this.deviceLease(now),
		};
	}

	// ---- 设备端处理

	async processingMode(): Promise<"local" | "prefer" | "cloud"> {
		const mode = this.get("processing_mode");
		return mode === "local" || mode === "cloud" ? mode : "prefer";
	}

	async setProcessingMode(mode: "local" | "prefer" | "cloud") {
		this.set("processing_mode", mode);
		if (mode === "cloud") this.set("device_until", null);
	}

	private deviceLease(now = Date.now()): DeviceLease | null {
		const until = Number(this.get("device_until"));
		return until > now ? { name: this.get("device_name") ?? "", until } : null;
	}

	/**
	 * 设备租约有效时返回 device: true，消费者直接 ack，并记下有消息被跳过，租约失效后由 Cron 补发。
	 */
	async gate(): Promise<{ device: boolean; localOnly: boolean }> {
		const device = this.deviceLease() !== null;
		const localOnly = this.get("processing_mode") === "local";
		if (device || localOnly) this.set("device_skipped", "1");
		return { device, localOnly };
	}

	/** 设备开始或继续接管任务（attach 和每次认领都调用）。 */
	async renewDevice(name: string): Promise<{ ok: true; until: number } | { ok: false; reason: "cloud" }> {
		if (this.get("processing_mode") === "cloud") return { ok: false, reason: "cloud" };
		const until = Date.now() + DEVICE_LEASE_MS;
		this.set("device_until", String(until));
		this.set("device_name", name.slice(0, 64));
		return { ok: true, until };
	}

	/** 当前的设备租约（后台处理页显示），没有或已过期为 null。 */
	async device(): Promise<DeviceLease | null> {
		return this.deviceLease();
	}

	/** 设备交还云端：租约立即失效。 */
	async detachDevice() {
		this.set("device_until", null);
	}

	/**
	 * Cron 用：租约已经失效、并且租约期间有消息被消费者跳过时返回 true（调用方据此补发）。
	 * 补发完以后调用 clearDeviceSkipped()；还有剩下的就留着标志，下一小时继续。
	 */
	async deviceSkippedPending(): Promise<boolean> {
		return this.get("processing_mode") !== "local" && this.get("device_skipped") === "1" && this.deviceLease() === null;
	}

	async clearDeviceSkipped() {
		if (this.get("processing_mode") !== "local" && this.deviceLease() === null) this.set("device_skipped", null);
	}

	async reserveJob(source: "device" | "cloud" = "cloud"): Promise<{ ok: true } | { ok: false; reason: string }> {
		// Policy may have changed while waiting for a processor slot.
		const mode = this.get("processing_mode");
		if ((source === "cloud" && mode === "local") || (source === "device" && mode === "cloud")) {
			this.set("device_skipped", "1");
			return { ok: false, reason: "policy" };
		}
		const now = Date.now();
		const day = today(now);
		this.add(day, "jobs", 1);
		this.cleanup(now);
		return { ok: true };
	}

	async recordContainer(seconds: number) {
		if (!(seconds > 0)) return;
		const now = Date.now();
		this.add(today(now), "containerSeconds", seconds);
	}
}

export const guardStub = (env: Env) => env.USAGE_GUARD.get(env.USAGE_GUARD.idFromName(GUARD_NAME));
