import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { useState } from "react";
import { api, errorText } from "../api";
import { fmtNumber, t } from "../i18n";
import { LibraryList } from "../library/LibraryList";
import { formatBytes } from "../timeline/format";
import { IconAlert, IconChevronRight, IconCompress, IconDuplicate, IconInfo, IconQuality } from "../ui/icons";
import { useDocumentTitle } from "../ui/title";

/**
 * 整理：重复照片、原图压缩。桌面端是侧边栏里的一项（/organize，这一页列出两个入口）；
 * 移动端没有单独的标签，两个入口平铺在资料库首页（LibraryHome 用同一份 ORGANIZE_ITEMS）。
 */

export const ORGANIZE_ITEMS = [
	{ to: "/duplicates", icon: IconDuplicate, title: () => t.duplicates.title, sub: () => t.organize.duplicatesSub },
	{ to: "/compress", icon: IconCompress, title: () => t.compress.title, sub: () => t.organize.compressSub },
	{ to: "/quality", icon: IconQuality, title: () => t.quality.title, sub: () => t.organize.qualitySub },
] as const;

/** 一个入口：图标 + 标题 + 一句说明，整行可点。 */
export function OrganizeLink({ item }: { item: (typeof ORGANIZE_ITEMS)[number] }) {
	const Icon = item.icon;
	return (
		<Link to={item.to} className="flex items-center gap-3 rounded-2xl border border-border bg-card p-4 transition hover:bg-surface">
			<span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-accent-soft text-accent-ink">
				<Icon />
			</span>
			<div className="min-w-0 flex-1">
				<div className="text-sm font-semibold">{item.title()}</div>
				<div className="truncate text-xs text-muted">{item.sub()}</div>
			</div>
			<IconChevronRight className="shrink-0 text-muted" />
		</Link>
	);
}

export function OrganizePage() {
	useDocumentTitle(t.organize.title);
	return (
		<div className="space-y-5">
			<h1 className="page-title pt-1">{t.organize.title}</h1>
			<p className="text-sm text-muted">{t.organize.intro}</p>
			<div className="grid gap-2 sm:grid-cols-2 lg:grid-cols-3">
				{ORGANIZE_ITEMS.map((item) => (
					<OrganizeLink key={item.to} item={item} />
				))}
			</div>
		</div>
	);
}

/** 整理下面的页面的标题：带上返回整理页的面包屑。 */
export function OrganizeTitle({ title, className = "" }: { title: string; className?: string }) {
	return (
		<div className={`page-title flex min-w-0 items-center gap-1 pt-1 ${className}`}>
			<Link to="/organize" className="shrink-0 text-muted hover:text-fg">
				{t.organize.title}
			</Link>
			<IconChevronRight size={20} className="shrink-0 text-muted" />
			<h1 className="truncate">{title}</h1>
		</div>
	);
}

// ------------------------------------------------------------------ 细节不足

/**
 * 细节不足：按预览 WebP 的体积从小到大列出照片 / Live Photo（预览长边统一 3840，所以越小≈细节越少，
 * 通常是被放大、虚焦或过曝的照片）。列表视图每行显示分辨率、原件大小和预览大小；选中后走资料库的常规操作（删除进回收站）。
 */
export function QualityPage() {
	useDocumentTitle(t.quality.title);
	return (
		<div className="space-y-5">
			<OrganizeTitle title={t.quality.title} className="flex-1" />
			<p className="flex items-start gap-2.5 rounded-2xl bg-notice px-4 py-3 text-sm">
				<IconQuality size={18} className="mt-0.5 shrink-0 text-muted" />
				<span>{t.quality.intro}</span>
			</p>
			<LibraryList
				source={{ key: ["quality"], path: "/quality" }}
				context={{ kind: "library" }}
				groupByDay={false}
				view="list"
				empty={t.quality.none}
			/>
		</div>
	);
}

// ------------------------------------------------------------------ 原图压缩

interface CompressSummary {
	candidates: { count: number; bytes: number };
	compressed: { count: number; before: number; after: number };
	skipped: number;
	/** “不压缩”列表按原因的张数（unknown 是没记原因的旧数据），和列表同样的条件 */
	reasons: Record<string, number>;
	queued: number;
	failed: number;
}

/** 原因的显示顺序：能通过缩小分辨率再处理的历史原因在前。 */
const REASON_ORDER = ["not-smaller", "webp-size", "unknown", "extra-data", "animated", "not-jpeg", "colourspace", "too-large"];

type CompressView = "compressed" | "skipped";

const pill = (on: boolean) =>
	`inline-flex h-9 items-center rounded-full px-4 text-sm font-medium transition ${on ? "bg-accent-soft text-accent-ink" : "text-fg/80 hover:bg-surface"}`;
const chip = (on: boolean) =>
	`inline-flex h-8 shrink-0 items-center gap-1.5 rounded-full border px-3 text-sm transition ${on ? "border-accent bg-accent-soft text-accent-ink" : "border-border text-fg/80 hover:bg-surface"}`;

/**
 * 压缩记录：这里只看结果和失败原因，不再承担挑选照片、设置参数。压缩从文件夹的选中照片操作进入，
 * 每次在弹窗里设置长边。排队 / 失败仍汇总到这里，详情跳“后台处理”。页面只在打开、操作后或点“刷新”时更新，不轮询。
 */
export function CompressPage() {
	useDocumentTitle(t.compress.title);
	const [view, setView] = useState<CompressView>("compressed");
	const [reason, setReason] = useState<string | undefined>();
	const summary = useQuery({ queryKey: ["compress", "summary"], queryFn: () => api<CompressSummary>("/compress/summary") });
	const s = summary.data;
	const refresh = () => void summary.refetch();
	const reasons = s ? REASON_ORDER.filter((r) => (s.reasons[r] ?? 0) > 0) : [];
	const skippedCount = s ? Object.values(s.reasons).reduce((a, b) => a + b, 0) : undefined;
	const counts: Record<CompressView, number | undefined> = { compressed: s?.compressed.count, skipped: skippedCount };
	const activeReason = reason && reasons.includes(reason) ? reason : undefined;
	const source =
		view === "compressed"
			? { key: ["compress", "compressed"], path: "/compress/done?state=compressed" }
			: {
					key: ["compress", "skipped", activeReason ?? "all"],
					path: `/compress/done?state=skipped${activeReason ? `&reason=${activeReason}` : ""}`,
				};

	return (
		<div className="space-y-5">
			<div className="flex flex-wrap items-center gap-2">
				<OrganizeTitle title={t.compress.title} className="flex-1" />
				<Link to="/folders/$folderId" params={{ folderId: "root" }} className="btn-primary">
					{t.compress.openFolders}
				</Link>
				<button type="button" className="btn" onClick={refresh} disabled={summary.isFetching}>
					{t.compress.refresh}
				</button>
			</div>
			<div className="flex items-start gap-2.5 rounded-2xl bg-notice px-4 py-3 text-sm">
				<IconInfo size={18} className="mt-0.5 shrink-0 text-muted" />
				<div className="space-y-1">
					<p>{t.compress.historyIntro}</p>
					{s && s.candidates.count > 0 && <p className="text-muted">{t.compress.available(s.candidates.count, formatBytes(s.candidates.bytes))}</p>}
				</div>
			</div>
			{summary.error && <p className="text-sm text-danger">{errorText(summary.error)}</p>}
			{s && s.compressed.count > 0 && (
				<p className="rounded-2xl border border-border bg-card px-4 py-3 text-sm font-medium tabular-nums">
					{t.compress.compressed(s.compressed.count, formatBytes(s.compressed.before), formatBytes(s.compressed.after))}
				</p>
			)}
			{s && (s.queued > 0 || s.failed > 0) && (
				<ul className="space-y-1 text-sm text-muted">
					{s.queued > 0 && (
						<li>
							{t.compress.queued(s.queued)}{" "}
							<Link to="/settings/processing" className="font-medium text-accent-ink hover:underline">
								{t.compress.viewJobs}
							</Link>
						</li>
					)}
					{s.failed > 0 && (
						<li className="flex items-center gap-1.5 text-danger">
							<IconAlert size={16} />
							{t.compress.failed(s.failed)}{" "}
							<Link to="/settings/processing" className="font-medium hover:underline">
								{t.compress.viewJobs}
							</Link>
						</li>
					)}
				</ul>
			)}
			<div className="flex flex-wrap items-center gap-1" role="tablist">
				{(["compressed", "skipped"] as const).map((v) => (
					<button key={v} type="button" role="tab" aria-selected={view === v} className={pill(view === v)} onClick={() => setView(v)}>
						{t.compress.views[v]}
						{counts[v] === undefined ? "" : ` ${fmtNumber(counts[v])}`}
					</button>
				))}
			</div>
			{view === "skipped" && reasons.length > 0 && (
				<div className="space-y-3">
					<div role="group" className="flex gap-2 overflow-x-auto [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
						<button type="button" aria-pressed={!activeReason} className={chip(!activeReason)} onClick={() => setReason(undefined)}>
							{t.compress.allReasons}
						</button>
						{reasons.map((r) => (
							<button
								key={r}
								type="button"
								aria-pressed={activeReason === r}
								className={chip(activeReason === r)}
								onClick={() => setReason(activeReason === r ? undefined : r)}
							>
								{t.compress.reasons[r]} <span className="tabular-nums text-muted">{fmtNumber(s!.reasons[r]!)}</span>
							</button>
						))}
					</div>
					<dl className="space-y-1.5 text-sm">
						{(activeReason ? [activeReason] : reasons).map((r) => (
							<div key={r}>
								<dt className="inline font-medium">{t.compress.reasons[r]}</dt>
								<dd className="ml-2 inline text-muted">{t.compress.reasonDetails[r]}</dd>
							</div>
						))}
					</dl>
				</div>
			)}
			<LibraryList
				key={source.key.join("/")}
				source={source}
				context={{ kind: "compress" }}
				groupByDay={false}
				view="list"
				empty={view === "compressed" ? t.compress.noneCompressed : t.compress.noneSkipped}
			/>
		</div>
	);
}
