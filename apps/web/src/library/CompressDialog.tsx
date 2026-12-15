import { useQuery } from "@tanstack/react-query";
import { COMPRESS_MAX_EDGE, COMPRESS_QUALITY, containerCost, type GuardStatus } from "@nana/shared";
import { useState } from "react";
import { api } from "../api";
import { t } from "../i18n";
import { Modal } from "./Modal";

/** 一张大图的粗略容器秒数，只用于操作前提醒，不限制实际处理。 */
const ESTIMATE_SECONDS = 15;

/** 每次压缩独立选择参数：统一 WebP / Q92；长边可以留作原尺寸，或输入任意有效像素上限。 */
export function CompressDialog({ count, onClose, onConfirm }: { count: number; onClose: () => void; onConfirm: (maxEdge: number) => void }) {
	const [limited, setLimited] = useState(false);
	const [edge, setEdge] = useState("4096");
	const maxEdge = Number(edge);
	const valid = !limited || (Number.isInteger(maxEdge) && maxEdge >= 1 && maxEdge <= COMPRESS_MAX_EDGE);
	const guard = useQuery({ queryKey: ["guard"], queryFn: () => api<GuardStatus>("/guard"), staleTime: 30_000, retry: false });

	let cost = "";
	if (guard.data?.device) cost = t.compress.onDevice;
	else if (guard.data) {
		const seconds = count * ESTIMATE_SECONDS;
		const usd = containerCost(guard.data.month.containerSeconds + seconds) - containerCost(guard.data.month.containerSeconds);
		cost = t.compress.estimate(Math.max(1, Math.round(seconds / 60)), usd <= 0 ? "$0" : usd < 0.01 ? "< $0.01" : `$${usd.toFixed(2)}`);
	}

	const submit = (e: React.FormEvent) => {
		e.preventDefault();
		if (valid) onConfirm(limited ? maxEdge : 0);
	};
	const choice = (on: boolean) =>
		`min-h-11 flex-1 rounded-xl border px-3 text-sm font-medium transition ${on ? "border-accent bg-accent-soft text-accent-ink" : "border-border text-fg hover:bg-surface"}`;

	return (
		<Modal title={t.compress.dialogTitle(count)} onClose={onClose}>
			<form onSubmit={submit}>
				<p className="text-sm leading-6 text-muted">{t.compress.dialogIntro}</p>
				<dl className="mt-4 grid grid-cols-2 gap-3 rounded-2xl bg-surface p-4 text-sm">
					<div>
						<dt className="text-muted">{t.compress.format}</dt>
						<dd className="mt-1 font-semibold">WebP</dd>
					</div>
					<div>
						<dt className="text-muted">{t.compress.quality}</dt>
						<dd className="mt-1 font-semibold tabular-nums">{COMPRESS_QUALITY}</dd>
					</div>
				</dl>
				<fieldset className="mt-5">
					<legend className="text-sm font-medium">{t.compress.resizeLabel}</legend>
					<div className="mt-2 flex gap-2" role="radiogroup" aria-label={t.compress.resizeLabel}>
						<button type="button" role="radio" aria-checked={!limited} className={choice(!limited)} onClick={() => setLimited(false)}>
							{t.compress.originalSize}
						</button>
						<button type="button" role="radio" aria-checked={limited} className={choice(limited)} onClick={() => setLimited(true)}>
							{t.compress.limitLongEdge}
						</button>
					</div>
					{limited && (
						<div className="mt-3">
							<label className="flex items-center gap-3 text-sm">
								<span className="shrink-0 text-muted">{t.compress.longEdge}</span>
								<span className="flex flex-1 items-center gap-2">
									<input
										className="field min-w-0 flex-1"
										type="number"
										inputMode="numeric"
										min={1}
										max={COMPRESS_MAX_EDGE}
										step={1}
										value={edge}
										aria-invalid={!valid}
										onChange={(e) => setEdge(e.target.value)}
										onKeyDown={(e) => e.stopPropagation()}
										autoFocus
									/>
									<span className="text-muted">px</span>
								</span>
							</label>
							<p className={`mt-2 text-xs ${valid ? "text-muted" : "text-danger"}`}>
								{valid ? t.compress.longEdgeHint : t.compress.invalidEdge(COMPRESS_MAX_EDGE)}
							</p>
						</div>
					)}
				</fieldset>
				<p className="mt-5 text-sm text-danger">{t.compress.confirmMessage}</p>
				{cost && <p className="mt-2 text-xs text-muted">{cost}</p>}
				<div className="mt-5 flex justify-end gap-2">
					<button type="button" className="btn" onClick={onClose}>
						{t.common.cancel}
					</button>
					<button type="submit" className="btn-solid-danger" disabled={!valid}>
						{t.compress.action}
					</button>
				</div>
			</form>
		</Modal>
	);
}
