import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import { api, errorText } from "../api";
import { t } from "../i18n";
import { Modal } from "../library/Modal";
import { confirmDialog } from "../ui/confirm";
import { IconPause, IconPlay, IconUndo } from "../ui/icons";
import { invalidatePeople } from "./model";

interface RebuildRun {
	id: string;
	status: "preparing" | "running" | "paused" | "done" | "reverted";
	undoing: boolean;
	undone: number;
	pausedFrom: "preparing" | "running" | null;
	total: number;
	processed: number;
	updatedAt: number;
}

/** 全库整理：页面打开时逐批推进；关闭弹窗后不再自动发请求，重新打开可继续。 */
export function RebuildDialog({ onClose }: { onClose: () => void }) {
	const qc = useQueryClient();
	const active = useQuery({
		queryKey: ["people", "rebuild", "active"],
		queryFn: () => api<{ run: RebuildRun | null }>("/face-rebuilds/active"),
		staleTime: 0,
		gcTime: 0,
	});
	const [run, setRun] = useState<RebuildRun | null>(null);
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const [rolledBack, setRolledBack] = useState<{ restored: number; skipped: number } | null>(null);
	const [retry, setRetry] = useState(0);
	const dirty = useRef(false);

	useEffect(() => {
		if (active.data?.run !== undefined) setRun(active.data.run);
	}, [active.data]);

	// run 的进度变化触发下一批；出错时依赖不变，不会形成失败请求循环。
	useEffect(() => {
		if (!run || (run.status !== "preparing" && run.status !== "running")) return;
		let cancelled = false;
		const timer = setTimeout(async () => {
			setBusy(true);
			setError(null);
			try {
				const res = await api<{ run: RebuildRun }>(`/face-rebuilds/${run.id}/advance`, { method: "POST", json: { batch: 100 } });
				if (cancelled) return;
				if (res.run.processed > 0) dirty.current = true;
				setRun(res.run);
			} catch (e) {
				if (!cancelled) setError(errorText(e));
			} finally {
				if (!cancelled) setBusy(false);
			}
		}, 120);
		return () => {
			cancelled = true;
			clearTimeout(timer);
		};
	}, [run?.id, run?.status, run?.processed, run?.total, run?.updatedAt, retry]);

	const stopUndo = useRef(false);
	useEffect(() => () => { stopUndo.current = true; }, []);
	const close = () => {
		stopUndo.current = true;
		if (dirty.current) invalidatePeople(qc);
		onClose();
	};
	const start = async () => {
		if (!(await confirmDialog({ title: t.people.rebuildStartTitle, message: t.people.rebuildStartMessage, confirmLabel: t.people.rebuildStart }))) return;
		setBusy(true);
		setError(null);
		try {
			const res = await api<{ run: RebuildRun }>("/face-rebuilds", { method: "POST" });
			setRun(res.run);
			setRolledBack(null);
		} catch (e) {
			setError(errorText(e));
		} finally {
			setBusy(false);
		}
	};
	const setPaused = async (paused: boolean) => {
		if (!run) return;
		setError(null);
		try {
			const res = await api<{ run: RebuildRun }>(`/face-rebuilds/${run.id}/${paused ? "pause" : "resume"}`, { method: "POST" });
			setRun(res.run);
		} catch (e) {
			setError(errorText(e));
		}
	};
	const rollback = async () => {
		if (!run || (!run.undoing && !(await confirmDialog({ title: t.people.rebuildRollbackConfirm, message: t.people.rebuildRollbackMessage, confirmLabel: t.people.rebuildRollback })))) return;
		setBusy(true);
		setError(null);
		try {
			stopUndo.current = false;
			do {
				const res = await api<{ restored: number; skipped: number; done: boolean }>(`/face-rebuilds/${run.id}/rollback`, { method: "POST" });
				dirty.current = true;
				if (res.done) {
					setRolledBack(res);
					setRun(null);
					invalidatePeople(qc);
					break;
				}
				setRun({ ...run, status: "paused", undoing: true, undone: res.restored + res.skipped });
			} while (!stopUndo.current);
		} catch (e) {
			setError(errorText(e));
		} finally {
			setBusy(false);
		}
	};

	const activeRun = run && ["preparing", "running", "paused"].includes(run.status);
	const percent = run?.total ? Math.min(100, ((run.undoing ? run.undone : run.processed) / run.total) * 100) : 0;
	return (
		<Modal title={t.people.rebuildTitle} onClose={close}>
			<div className="space-y-5">
				{active.isPending && <p className="py-8 text-center text-sm text-muted">{t.common.loading}…</p>}
				{active.error && <p className="text-sm text-danger">{errorText(active.error)}</p>}
				{rolledBack && <p className="rounded-xl bg-surface p-4 text-sm leading-6">{t.people.rebuildRollbackDone(rolledBack.restored, rolledBack.skipped)}</p>}
				{!run && !active.isPending && !rolledBack && (
					<>
						<p className="text-sm leading-6 text-muted">{t.people.rebuildIntro}</p>
						<p className="rounded-xl bg-surface p-3 text-sm leading-6">{t.people.rebuildPriority}</p>
						<button className="btn-primary w-full justify-center" disabled={busy} onClick={() => void start()}>{t.people.rebuildStart}</button>
					</>
				)}
				{run && (
					<>
						<div className="space-y-2">
							<div className="flex items-center justify-between text-sm">
								<span className="font-medium">
									{run.undoing ? t.people.undoing : run.status === "preparing" ? t.people.rebuildPreparing : run.status === "running" ? t.people.rebuildRunning : run.status === "paused" ? t.people.rebuildPaused : t.people.rebuildDone}
								</span>
								<span className="tabular-nums text-muted">{run.status === "preparing" ? t.people.rebuildSnapshot(run.total) : t.people.rebuildProgress(run.undoing ? run.undone : run.processed, run.total)}</span>
							</div>
							<div className="h-2 overflow-hidden rounded-full bg-surface">
								<div className="h-full rounded-full bg-accent transition-[width]" style={{ width: `${run.status === "done" ? 100 : percent}%` }} />
							</div>
						</div>
						<p className="text-xs leading-5 text-muted">{run.status === "done" ? t.people.rebuildDoneHint : t.people.rebuildContinueNote}</p>
						{error && !run.undoing && <button className="btn w-full justify-center" onClick={() => setRetry((n) => n + 1)}>{t.people.rebuildRetry}</button>}
						<div className="flex flex-wrap justify-end gap-2 border-t border-border pt-4">
							{run.status === "done" && <button className="btn-primary" disabled={busy} onClick={() => void start()}>{t.people.rebuildRestart}</button>}
							{run.undoing ? (busy && <button className="btn" onClick={() => { stopUndo.current = true; }}>{t.people.rebuildPause}</button>) : run.status === "paused" ? (
								<button className="btn-primary" disabled={busy} onClick={() => void setPaused(false)}><IconPlay size={17} />{t.people.rebuildResume}</button>
							) : activeRun ? (
								<button className="btn" disabled={busy} onClick={() => void setPaused(true)}><IconPause size={17} />{t.people.rebuildPause}</button>
							) : null}
							<button className="btn text-danger" disabled={busy} onClick={() => void rollback()}><IconUndo size={17} />{run.undoing ? t.people.continueUndo : t.people.rebuildRollback}</button>
						</div>
					</>
				)}
				{error && <p className="text-center text-sm text-danger">{error}</p>}
			</div>
		</Modal>
	);
}
