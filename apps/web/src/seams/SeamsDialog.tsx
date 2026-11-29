import { useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import { errorText } from "../api";
import { t } from "../i18n";
import { stitchPhotos } from "../library/actions";
import { Modal } from "../library/Modal";
import { thumbUrl, type TimelineItem } from "../timeline/types";
import { confirmDialog } from "../ui/confirm";
import { IconStitch } from "../ui/icons";
import { ignoreHorizontalPair } from "./cache";
import { SEAM_SCAN_BATCH, type SeamPair } from "./detector";
import { folderScanAssets, mergeFolderScanAssets, scanHorizontalSeams, type FolderScanAssets } from "./scanner";
import type { SeamScanMessage } from "./types";

const pairKey = (p: SeamPair) => `${p.leftId}:${p.rightId}`;

/** 两张缩略图按各自长宽比紧贴排列，容器整体始终放进弹窗，不变形、不裁掉接缝。 */
function HorizontalPreview({ pair, items }: { pair: SeamPair; items: Map<string, TimelineItem> }) {
	const left = items.get(pair.leftId);
	const right = items.get(pair.rightId);
	if (!left || !right) return null;
	const lw = left[1] / left[2];
	const rw = right[1] / right[2];
	const ratio = lw + rw;
	return (
		<div
			className="mx-auto flex overflow-hidden rounded-xl bg-surface"
			style={{ width: `min(100%, calc(12rem * ${ratio}))`, aspectRatio: String(ratio) }}
			aria-label={t.seams.match(Math.round(pair.score * 100))}
		>
			<div className="min-w-0" style={{ flex: `${lw} 1 0` }}>
				<img src={thumbUrl(left[0], left[7])} alt="" loading="lazy" className="h-full w-full object-cover" draggable={false} />
			</div>
			<div className="min-w-0" style={{ flex: `${rw} 1 0` }}>
				<img src={thumbUrl(right[0], right[7])} alt="" loading="lazy" className="h-full w-full object-cover" draggable={false} />
			</div>
		</div>
	);
}

export function SeamsDialog({ folderId, onClose }: { folderId: string; onClose: () => void }) {
	const qc = useQueryClient();
	const [phase, setPhase] = useState<"loading" | "ready" | "scanning" | "done">("loading");
	const [folder, setFolder] = useState<FolderScanAssets | null>(null);
	const [progress, setProgress] = useState({ done: 0, total: 0, cached: 0, failed: 0 });
	const [pairs, setPairs] = useState<SeamPair[]>([]);
	const [visible, setVisible] = useState(10);
	const [error, setError] = useState<string | null>(null);
	const [notice, setNotice] = useState<string | null>(null);
	const [joining, setJoining] = useState<string | null>(null);
	const [loadingMore, setLoadingMore] = useState(false);
	const stopRef = useRef<(() => void) | null>(null);
	const activeRef = useRef(true);

	useEffect(() => {
		activeRef.current = true;
		let active = true;
		folderScanAssets(folderId)
			.then((value) => {
				if (!active) return;
				setFolder(value);
				setProgress((p) => ({ ...p, total: value.assets.length }));
				setPhase("ready");
			})
			.catch((e) => {
				if (!active) return;
				setError(errorText(e));
				setPhase("ready");
			});
		return () => {
			active = false;
			activeRef.current = false;
			stopRef.current?.();
			stopRef.current = null;
		};
	}, [folderId]);

	const start = (scanFolder: FolderScanAssets | null = folder) => {
		if (!scanFolder || scanFolder.assets.length < 2) return;
		stopRef.current?.();
		setError(null);
		setNotice(null);
		setPairs([]);
		setVisible(10);
		setProgress({ done: 0, total: scanFolder.assets.length, cached: 0, failed: 0 });
		setPhase("scanning");
		const onMessage = (message: SeamScanMessage) => {
			if (message.type === "progress") {
				setProgress({ done: message.done, total: message.total, cached: message.cached, failed: message.failed });
				return;
			}
			stopRef.current?.();
			stopRef.current = null;
			if (message.type === "error") {
				setError(message.error);
				setPhase("ready");
			} else {
				setPairs(message.pairs);
				setProgress({ done: message.total, total: message.total, cached: message.cached, failed: message.failed });
				setPhase("done");
			}
		};
		stopRef.current = scanHorizontalSeams(scanFolder.assets, onMessage);
	};

	const continueScan = async () => {
		const current = folder;
		if (!current || current.next === null || loadingMore) return;
		setLoadingMore(true);
		setError(null);
		try {
			const batch = await folderScanAssets(folderId, current.next);
			if (!activeRef.current) return;
			const merged = mergeFolderScanAssets(current, batch);
			setFolder(merged);
			// 扫描累计列表：旧照片直接读缓存，新照片才会下载、解码，同时覆盖跨批次候选。
			start(merged);
		} catch (e) {
			if (activeRef.current) setError(errorText(e));
		} finally {
			if (activeRef.current) setLoadingMore(false);
		}
	};

	const stop = () => {
		stopRef.current?.();
		stopRef.current = null;
		setPhase("ready");
	};

	const dismiss = (pair: SeamPair) => {
		setPairs((all) => all.filter((p) => pairKey(p) !== pairKey(pair)));
		void ignoreHorizontalPair(pair);
	};

	const stitch = async (pair: SeamPair) => {
		if (joining) return;
		const ok = await confirmDialog({
			title: t.seams.stitchTitle,
			message: t.compose.stitchNote,
			confirmLabel: t.compose.stitch,
		});
		if (!ok) return;
		setJoining(pairKey(pair));
		setError(null);
		setNotice(null);
		try {
			await stitchPhotos(qc, [pair.leftId, pair.rightId], "horizontal");
			// 两张原图即将变成处理中的拼接任务，不再让它们参与其他候选。
			setPairs((all) => all.filter((p) => ![pair.leftId, pair.rightId].includes(p.leftId) && ![pair.leftId, pair.rightId].includes(p.rightId)));
			setNotice(t.seams.started);
		} catch (e) {
			setError(errorText(e));
		} finally {
			setJoining(null);
		}
	};

	const total = folder?.assets.length ?? 0;
	const hasMore = folder?.next != null;
	return (
		<Modal title={t.seams.title} onClose={onClose} wide>
			<p className="text-sm leading-6 text-muted">{t.seams.intro}</p>
			{hasMore && <p className="mt-3 rounded-xl bg-notice px-3 py-2 text-sm">{t.seams.batches(SEAM_SCAN_BATCH)}</p>}
			{error && <p className="mt-3 text-sm text-danger">{error}</p>}
			{notice && <p className="mt-3 rounded-xl bg-notice px-3 py-2 text-sm">{notice}</p>}

			{phase === "loading" && <div className="skeleton mt-5 h-20 w-full rounded-xl" />}
			{phase === "ready" && folder && (
				<div className="mt-5 rounded-xl bg-surface px-4 py-3 text-sm">
					<p>{t.seams.photos(total)}</p>
					{total < 2 && <p className="mt-1 text-muted">{t.seams.tooFew}</p>}
				</div>
			)}
			{phase === "scanning" && (
				<div className="mt-5 space-y-3">
					<progress className="h-2 w-full accent-accent" value={progress.done} max={Math.max(1, progress.total)} aria-label={t.seams.title} />
					<div className="text-sm">
						<p>{t.seams.scanning(progress.done, progress.total)}</p>
						{progress.cached > 0 && <p className="mt-1 text-muted">{t.seams.cached(progress.cached)}</p>}
						{progress.failed > 0 && <p className="mt-1 text-danger">{t.seams.failed(progress.failed)}</p>}
					</div>
				</div>
			)}
			{phase === "done" && (
				<div className="mt-5">
					<p className="text-sm text-muted">{t.seams.summary(pairs.length, progress.total)}</p>
					{progress.failed > 0 && <p className="mt-2 text-sm text-danger">{t.seams.failed(progress.failed)}</p>}
					{pairs.length === 0 ? (
						<p className="py-10 text-center text-sm text-muted">{t.seams.none}</p>
					) : (
						<ul className="mt-4 space-y-3">
							{pairs.slice(0, visible).map((pair) => (
								<li key={pairKey(pair)} className="rounded-2xl border border-border p-3">
									<HorizontalPreview pair={pair} items={folder?.items ?? new Map()} />
									<div className="mt-3 flex flex-wrap items-center gap-2">
										<span className="mr-auto text-xs font-medium tabular-nums text-muted">{t.seams.match(Math.round(pair.score * 100))}</span>
										<button className="btn" disabled={!!joining} onClick={() => dismiss(pair)}>
											{t.seams.notPair}
										</button>
										<button className="btn-primary inline-flex items-center gap-1.5" disabled={!!joining} onClick={() => void stitch(pair)}>
											<IconStitch size={16} />
											{t.compose.stitch}
										</button>
									</div>
								</li>
							))}
						</ul>
					)}
					{visible < pairs.length && (
						<div className="mt-4 text-center">
							<button className="btn" onClick={() => setVisible((n) => n + 10)}>{t.seams.showMore}</button>
						</div>
					)}
				</div>
			)}

			<div className="mt-5 flex flex-wrap justify-end gap-2">
				{phase === "scanning" ? (
					<button className="btn" onClick={stop}>{t.seams.stop}</button>
				) : (
					<button className="btn" onClick={onClose}>{t.common.close}</button>
				)}
				{phase === "ready" && (
					<button className="btn-primary" disabled={!folder || total < 2} onClick={() => start()}>{t.seams.start}</button>
				)}
				{phase === "done" && (
					<>
						<button className={hasMore ? "btn" : "btn-primary"} disabled={total < 2 || !!joining || loadingMore} onClick={() => start()}>{t.seams.rescan}</button>
						{hasMore && (
							<button className="btn-primary" disabled={!!joining || loadingMore} onClick={() => void continueScan()}>
								{loadingMore ? t.seams.loadingMore : t.seams.continue}
							</button>
						)}
					</>
				)}
			</div>
		</Modal>
	);
}
