import { useMutation, useQueryClient } from "@tanstack/react-query";
import { SMART_SET_SUGGEST_FLOOR } from "@nana/shared";
import { useState } from "react";
import { api, errorText } from "../api";
import { t } from "../i18n";
import { invalidateLibrary } from "../library/actions";
import type { SmartSetDetail } from "../library/queries";

export function TopicTagSettings({ d }: { d: SmartSetDetail }) {
	const qc = useQueryClient();
	const [tag, setTag] = useState(d.tag ?? "");
	const [automatic, setAutomatic] = useState(d.auto_threshold != null);
	const [auto, setAuto] = useState(String(d.auto_threshold ?? 0.9));
	const [review, setReview] = useState(String(d.review_threshold));
	const bound = tag.trim() || null;
	const threshold = bound && automatic ? Number(auto) : null;
	const invalid = threshold !== null && Number(review) > threshold;
	const changed = bound !== d.tag || threshold !== d.auto_threshold || Number(review) !== d.review_threshold;
	const save = useMutation({
		mutationFn: () => api(`/smart-sets/${d.id}/tag`, {
			method: "PUT", json: { tag: bound, auto: threshold, review: Number(review) },
		}),
		onSuccess: () => invalidateLibrary(qc),
	});
	const numeric = { type: "number", min: SMART_SET_SUGGEST_FLOOR, max: 1, step: 0.01, required: true, className: "ml-2 w-20 rounded border border-border bg-transparent px-2 py-1" };
	return (
		<details className="rounded-xl border border-border p-3 text-sm">
			<summary className="cursor-pointer font-medium">
				{t.topics.tagBinding} · {d.tag ? `#${d.tag} · ${d.auto_threshold == null ? t.topics.confirmOnly : t.topics.autoTag + " ≥ " + d.auto_threshold}` : t.topics.unbound}
			</summary>
			<form className="mt-3 space-y-3" onSubmit={(e) => { e.preventDefault(); if (changed && !invalid) save.mutate(); }}>
				<p className="text-muted">{t.topics.bindingHint}</p>
				<fieldset disabled={save.isPending} className="flex flex-wrap items-center gap-3">
					<input className="min-w-0 rounded border border-border bg-transparent px-2 py-1" aria-label={t.topics.tagBinding}
						placeholder={d.name} maxLength={64} value={tag} onChange={(e) => setTag(e.target.value)} />
					{bound && <>
						<label><input type="checkbox" checked={automatic} onChange={(e) => setAutomatic(e.target.checked)} /> {t.topics.autoTag}</label>
						{automatic && <label>{t.topics.autoScore}<input {...numeric} value={auto} onChange={(e) => setAuto(e.target.value)} /></label>}
						<label>{t.topics.reviewMinimum}<input {...numeric} value={review} onChange={(e) => setReview(e.target.value)} /></label>
					</>}
					<button className="btn-primary" disabled={invalid || !changed}>{t.common.save}</button>
				</fieldset>
				{invalid && <p className="text-danger">{t.topics.thresholdError}</p>}
				{save.error && <p className="text-danger">{errorText(save.error)}</p>}
			</form>
		</details>
	);
}
