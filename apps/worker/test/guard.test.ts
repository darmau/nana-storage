import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { DEFAULT_PROCESSORS } from "@nana/shared";
import { guardStub } from "../src/guard";

describe("UsageGuard", () => {
	it("keeps local-only protection after detach and rejects stale claims in cloud mode", async () => {
		const guard = guardStub(env);
		expect(await guard.processingMode()).toBe("prefer");
		await guard.setProcessingMode("local");
		expect((await guard.renewDevice("mac")).ok).toBe(true);
		await guard.detachDevice();
		expect((await guard.gate()).localOnly).toBe(true);
		expect(await guard.deviceSkippedPending()).toBe(false);
		expect((await guard.reserveJob()).ok).toBe(false);
		expect((await guard.reserveJob("device")).ok).toBe(true);
		await guard.setProcessingMode("cloud");
		expect(await guard.deviceSkippedPending()).toBe(true);
		expect((await guard.renewDevice("mac")).ok).toBe(false);
		expect((await guard.reserveJob("device")).ok).toBe(false);
		expect((await guard.reserveJob()).ok).toBe(true);
		await guard.setProcessingMode("prefer");
		await guard.clearDeviceSkipped();
	});

	it("tracks jobs and container time for estimates", async () => {
		const guard = guardStub(env);
		for (let i = 0; i < 50; i++) expect((await guard.reserveJob()).ok).toBe(true);
		await guard.recordContainer(3 * 3600);
		const status = await guard.status();
		expect(status.month.jobs).toBeGreaterThanOrEqual(50);
		expect(status.month.containerSeconds).toBeGreaterThanOrEqual(3 * 3600);
	});

	describe("container slots", () => {
		const leases: string[] = [];
		const take = async (waitMs = 0) => {
			const g = await guardStub(env).acquireSlot(waitMs);
			if (g.ok) leases.push(g.lease);
			return g;
		};
		beforeEach(async () => {
			for (const l of leases.splice(0)) await guardStub(env).releaseSlot(l);
		});

		it("hands out distinct slots up to the default processor count, then reports busy", async () => {
			const slots = [];
			for (let i = 0; i < DEFAULT_PROCESSORS; i++) {
				const g = await take();
				expect(g.ok).toBe(true);
				if (g.ok) slots.push(g.slot);
			}
			expect(new Set(slots).size).toBe(DEFAULT_PROCESSORS);
			expect(Math.max(...slots)).toBe(DEFAULT_PROCESSORS - 1);
			expect(await take(50)).toEqual({ ok: false, reason: "busy" });
			expect((await guardStub(env).status()).busySlots).toBe(DEFAULT_PROCESSORS);
		});

		it("wakes a waiter as soon as a slot is released", async () => {
			for (let i = 0; i < DEFAULT_PROCESSORS; i++) await take();
			const waiting = take(10_000);
			const released = leases.shift()!;
			await guardStub(env).releaseSlot(released);
			const g = await waiting;
			expect(g.ok).toBe(true);
		});
	});
});
