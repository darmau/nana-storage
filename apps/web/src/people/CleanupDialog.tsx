import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { api, errorText } from "../api";
import { t } from "../i18n";
import { Modal } from "../library/Modal";
import { thumbUrl } from "../timeline/types";
import { IconCheck, IconClose, IconUndo } from "../ui/icons";
import { FaceAvatar, invalidatePeople, type FaceRef, type Person, personName } from "./model";

interface CleanupGroup {
	face: FaceRef;
	count: number;
	samples: FaceRef[];
}
type ScoredFace = FaceRef & { positive: number; negative: number };
interface CleanupPreview {
	total: number;
	anchored: number;
	kept: number;
	removed: number;
	uncertain: number;
	removeSample: ScoredFace[];
	uncertainSample: ScoredFace[];
}
interface CleanupResult extends Omit<CleanupPreview, "removeSample" | "uncertainSample"> {
	cleanupId: string | null;
}
type Stage = "review" | "preview" | "done";

/** 人物整理：先审核有差异的代表组，再预览影响，最后才修改归属；每次执行都可以通过快照撤销。 */
export function CleanupDialog({ person, onClose }: { person: Person; onClose: () => void }) {
	const qc = useQueryClient();
	const representatives = useQuery({
		queryKey: ["people", person.id, "cleanup", "representatives"],
		queryFn: () => api<{ total: number; confirmed: number; items: CleanupGroup[] }>(`/people/${person.id}/cleanup/representatives`),
		staleTime: 0,
		gcTime: 0,
	});
	const [answers, setAnswers] = useState<Record<string, boolean>>({});
	const [stage, setStage] = useState<Stage>("review");
	const [preview, setPreview] = useState<CleanupPreview | null>(null);
	const [result, setResult] = useState<CleanupResult | null>(null);
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const [undone, setUndone] = useState<{ restored: number; skipped: number } | null>(null);
	const name = personName(person);
	const answerList = Object.entries(answers).map(([faceId, correct]) => ({ faceId, correct }));
	const yesCount = answerList.filter((a) => a.correct).length;
	const changed = result !== null;

	const close = () => {
		if (changed) invalidatePeople(qc);
		onClose();
	};
	const answer = (faceId: string, correct: boolean) => {
		setAnswers((old) => {
			const next = { ...old };
			if (next[faceId] === correct) delete next[faceId];
			else next[faceId] = correct;
			return next;
		});
	};
	const run = async (path: string) => {
		setBusy(true);
		setError(null);
		try {
			return await api<CleanupPreview & CleanupResult>(path, { method: "POST", json: { answers: answerList } });
		} catch (e) {
			setError(errorText(e));
			return null;
		} finally {
			setBusy(false);
		}
	};
	const showPreview = async () => {
		const data = await run(`/people/${person.id}/cleanup/preview`);
		if (!data) return;
		setPreview(data);
		setStage("preview");
	};
	const apply = async () => {
		const data = await run(`/people/${person.id}/cleanup`);
		if (!data) return;
		setResult(data);
		setStage("done");
		invalidatePeople(qc);
	};
	const rollback = async () => {
		if (!result?.cleanupId) return;
		setBusy(true);
		setError(null);
		try {
			const data = await api<{ restored: number; skipped: number }>(`/people/${person.id}/cleanup/${result.cleanupId}/rollback`, { method: "POST" });
			setUndone(data);
			invalidatePeople(qc);
		} catch (e) {
			setError(errorText(e));
		} finally {
			setBusy(false);
		}
	};

	const title = stage === "review" ? t.people.cleanupTitle(name) : stage === "preview" ? t.people.cleanupPreview : t.people.cleanupDone;
	return (
		<Modal title={title} onClose={close} wide>
			{stage === "review" && (
				<div className="space-y-4">
					<p className="text-sm leading-6 text-muted">{t.people.cleanupIntro}</p>
					{representatives.isPending && <p className="py-10 text-center text-sm text-muted">{t.common.loading}…</p>}
					{representatives.error && <p className="text-sm text-danger">{errorText(representatives.error)}</p>}
					{representatives.data && !representatives.data.items.length && <p className="py-8 text-center text-sm text-muted">{t.people.cleanupNoItems}</p>}
					<div className="grid gap-3 sm:grid-cols-2">
						{representatives.data?.items.map((group) => {
							const selected = answers[group.face.id];
							return (
								<div key={group.face.id} className={`rounded-2xl border p-3 transition ${selected === undefined ? "border-border" : selected ? "border-accent bg-accent/5" : "border-danger bg-danger/5"}`}>
									<div className="flex items-center justify-center gap-1">
										{group.samples.map((face) => <FaceAvatar key={face.id} face={face} size={56} />)}
										<img src={thumbUrl(group.face.assetId, group.face.rev)} alt="" className="ml-1 h-14 w-14 rounded-xl bg-surface object-cover" draggable={false} />
									</div>
									<p className="mt-2 text-center text-xs tabular-nums text-muted">{t.people.cleanupGroup(group.count)}</p>
									<div className="mt-3 grid grid-cols-2 gap-2">
										<button className={`btn justify-center px-2 ${selected === false ? "border-danger text-danger" : ""}`} onClick={() => answer(group.face.id, false)}>
											<IconClose size={16} />{t.people.no}
										</button>
										<button className={`btn justify-center px-2 ${selected === true ? "border-accent bg-accent text-accent-fg" : ""}`} onClick={() => answer(group.face.id, true)}>
											<IconCheck size={16} />{t.people.yes}
										</button>
									</div>
								</div>
							);
						})}
					</div>
					<div className="flex items-center gap-3 border-t border-border pt-4">
						<span className="mr-auto text-xs text-muted">{t.people.cleanupAnswered(answerList.length, representatives.data?.items.length ?? 0)}</span>
						<button className="btn-primary" disabled={busy || !answerList.length || (!yesCount && !representatives.data?.confirmed)} onClick={() => void showPreview()}>
							{t.people.cleanupPreview}
						</button>
					</div>
				</div>
			)}

			{stage === "preview" && preview && (
				<div className="space-y-5">
					<div className="grid grid-cols-3 gap-2 text-center">
						<div className="rounded-xl bg-surface p-3"><div className="text-xl font-bold tabular-nums">{preview.kept + preview.anchored}</div><div className="text-xs text-muted">{t.people.cleanupKept}</div></div>
						<div className="rounded-xl bg-surface p-3"><div className="text-xl font-bold tabular-nums text-danger">{preview.removed}</div><div className="text-xs text-muted">{t.people.cleanupRemoved}</div></div>
						<div className="rounded-xl bg-surface p-3"><div className="text-xl font-bold tabular-nums">{preview.uncertain}</div><div className="text-xs text-muted">{t.people.cleanupUncertain}</div></div>
					</div>
					<p className="text-sm leading-6 text-muted">{t.people.cleanupPreviewHint}</p>
					{preview.removeSample.length > 0 && <FaceSample title={t.people.cleanupRemoveSample} faces={preview.removeSample} />}
					{preview.uncertainSample.length > 0 && <FaceSample title={t.people.cleanupUncertainSample} faces={preview.uncertainSample} />}
					<div className="flex justify-end gap-2 border-t border-border pt-4">
						<button className="btn" disabled={busy} onClick={() => setStage("review")}>{t.people.cleanupBack}</button>
						<button className="btn-primary" disabled={busy} onClick={() => void apply()}>{busy ? t.common.loading : t.people.cleanupApply}</button>
					</div>
				</div>
			)}

			{stage === "done" && result && (
				<div className="space-y-5 py-2 text-center">
					<p className="text-sm leading-7 text-muted">{t.people.cleanupResult(result.removed, result.uncertain)}</p>
					{undone && <p className="text-sm text-muted">{t.people.cleanupUndone(undone.restored, undone.skipped)}</p>}
					<div className="flex justify-center gap-2">
						{result.cleanupId && !undone && <button className="btn" disabled={busy} onClick={() => void rollback()}><IconUndo size={17} />{t.people.cleanupUndo}</button>}
						<button className="btn-primary" onClick={close}>{t.people.done}</button>
					</div>
				</div>
			)}
			{error && <p className="mt-4 text-center text-sm text-danger">{error}</p>}
		</Modal>
	);
}

function FaceSample({ title, faces }: { title: string; faces: ScoredFace[] }) {
	return (
		<div>
			<h3 className="mb-2 text-sm font-medium">{title}</h3>
			<div className="grid max-h-44 grid-cols-6 gap-2 overflow-y-auto rounded-xl bg-surface p-3 sm:grid-cols-8">
				{faces.map((face) => <FaceAvatar key={face.id} face={face} size={40} />)}
			</div>
		</div>
	);
}
