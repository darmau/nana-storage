import { type InfiniteData, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link, useRouterState, useSearch } from "@tanstack/react-router";
import { useEffect, useState } from "react";
import { api, errorText } from "../api";
import { t } from "../i18n";
import { coverUrl, type ListSource, type Page } from "../library/queries";
import { thumbUrl } from "../timeline/types";

export type Visit = { path: string; label: string; asset: string | null; rev: number; position: number; visited: number; visits: number; pinned: number };
export const visitsQuery = { queryKey: ["gallery", "visits"], queryFn: () => api<Visit[]>("/gallery/visits"), staleTime: 30000 };
type Portrait = { id: string; name: string; folder: string | null; label: string; cover: string | null; sample: string | null; recursive: number };
export const portraitsQuery = { queryKey: ["gallery", "portraits"], queryFn: () => api<Portrait[]>("/gallery/portraits") };
export function Pins() {
	const pins = useQuery(visitsQuery).data?.filter((v) => v.pinned);
	if (!pins?.length) return null;
	return (
		<div className="my-2 border-y border-border py-2">
			{pins.map((v) => (
				<Link key={v.path} to={v.path as "/"} className="block truncate rounded-xl px-4 py-2 text-sm hover:bg-surface">
					★ {v.label}
				</Link>
			))}
		</div>
	);
}

export function Bookmark({ label, source }: { label?: string; source: ListSource }) {
	const path = useRouterState({ select: (s) => s.location.pathname });
	const { a } = useSearch({ strict: false }) as { a?: string };
	const qc = useQueryClient();
	const pinned = !!useQuery(visitsQuery).data?.find((v) => v.path === path)?.pinned;
	const { mutate, error } = useMutation({
		mutationFn: (json: object) => api("/gallery/visits", { method: "POST", json }),
		onSuccess: () => qc.invalidateQueries({ queryKey: visitsQuery.queryKey }),
	});
	useEffect(() => {
		if (!label) return;
		const timer = setTimeout(
			() => {
				let position: number | undefined;
				if (a)
					for (const [, list] of qc.getQueriesData<InfiniteData<Page, number>>({ queryKey: ["list", ...source.key] })) {
						if (!list) continue;
						for (const [i, page] of list.pages.entries()) {
							const j = page.items.findIndex((it) => it[0] === a);
							if (j >= 0) {
								position = (list.pageParams[i] ?? 0) + j;
								break;
							}
						}
						if (position !== undefined) break;
					}
				mutate({ path, label, asset: a, position });
			},
			a ? 650 : 1200,
		);
		return () => clearTimeout(timer);
	}, [a, label, path, mutate, qc, source.path]);
	if (!label) return null;
	const title = pinned ? t.gallery.unpin : t.gallery.pin;
	return (
		<button
			className="icon-btn text-xl"
			title={error ? errorText(error) : title}
			aria-label={title}
			aria-pressed={pinned}
			onClick={() => mutate({ path, label, pinned: !pinned })}
		>
			{pinned ? "★" : "☆"}
		</button>
	);
}

export function FolderPortrait({ folder, label }: { folder: string; label: string }) {
	const { data, error } = useQuery(portraitsQuery);
	const qc = useQueryClient();
	const [open, setOpen] = useState(false);
	const [portrait, select] = useState("");
	const [recursive, setRecursive] = useState(true);
	const [name, setName] = useState(label);
	const change = useMutation({
		mutationFn: (json: object) => api("/gallery/portraits", { method: "POST", json }),
		onSuccess: () => {
			void qc.invalidateQueries({ queryKey: portraitsQuery.queryKey });
			void qc.invalidateQueries({ queryKey: ["list", "portrait"] });
			setOpen(false);
			select("");
		},
	});
	const links = data?.filter((x) => x.folder === folder) ?? [];
	return (
		<div className="flex flex-wrap items-center gap-3 text-sm">
			{links.map((p) => (
				<Link key={p.id} to="/portraits/$id" params={{ id: p.id }} className="font-medium text-accent-ink">
					{p.name} ›
				</Link>
			))}
			<button className="text-muted hover:text-fg" onClick={() => setOpen(!open)}>
				{open ? t.gallery.close : t.gallery.linkPerson}
			</button>
			{open && (
				<form
					className="flex w-full flex-wrap items-center gap-3 rounded-xl bg-surface p-4"
					onSubmit={(e) => {
						e.preventDefault();
						change.mutate({ folder, portrait: portrait || undefined, name: portrait ? undefined : name, recursive });
					}}
				>
					<select className="rounded-lg bg-card p-2" value={portrait} onChange={(e) => select(e.target.value)} aria-label={t.gallery.person}>
						<option value="">{t.gallery.newPerson}</option>
						{[...new Map(data?.map((x) => [x.id, x])).values()]
							.filter((x) => !links.some((l) => l.id === x.id))
							.map((x) => (
								<option key={x.id} value={x.id}>
									{x.name}
								</option>
							))}
					</select>
					{!portrait && (
						<input
							className="min-w-0 rounded-lg bg-card p-2"
							required
							maxLength={160}
							value={name}
							aria-label={t.gallery.nameOrAlias}
							onChange={(e) => setName(e.target.value)}
						/>
					)}
					<label>
						<input type="checkbox" checked={recursive} onChange={(e) => setRecursive(e.target.checked)} /> {t.gallery.includeSubfolders}
					</label>
					<button className="btn-primary" disabled={change.isPending || !data}>
						{t.gallery.link}
					</button>
					{links.map((p) => (
						<button
							type="button"
							className="btn"
							key={p.id}
							disabled={change.isPending}
							onClick={() => change.mutate({ folder, portrait: p.id, remove: true, recursive: false })}
						>
							{t.gallery.unlink} · {p.name}
						</button>
					))}
					{(change.error || error) && <span className="text-danger">{errorText(change.error || error)}</span>}
				</form>
			)}
		</div>
	);
}

export function PortraitShelf({ home = false }: { home?: boolean }) {
	const { data, error } = useQuery(portraitsQuery);
	const visits = useQuery(visitsQuery).data ?? [];
	const suggestions = useQuery({
		queryKey: ["gallery", "suggestions"],
		queryFn: () => api<{ id: string; name: string; cover: string | null }[]>("/gallery/suggestions"),
		enabled: home,
	});
	const cards = new Map<string, { label: string; url: string | null; rank: number }>();
	for (const v of visits)
		if (home && v.path.startsWith("/people/") && v.asset)
			cards.set(v.path, { label: v.label, url: thumbUrl(v.asset, v.rev), rank: v.visits + v.pinned * 100000 });
	for (const p of data ?? []) {
		const path = "/portraits/" + p.id,
			v = visits.find((x) => x.path === path);
		const old = cards.get(path);
		cards.set(path, {
			label: p.name,
			url: coverUrl(p.cover) ?? old?.url ?? coverUrl(p.sample) ?? (v?.asset ? thumbUrl(v.asset, v.rev) : null),
			rank: (v?.visits ?? 0) + (v?.pinned ?? 0) * 100000,
		});
	}
	if (home && Array.isArray(suggestions.data))
		for (const p of suggestions.data) {
			const path = "/people/" + p.id;
			if (p.cover && !cards.has(path) && !data?.some((x) => x.name === p.name)) cards.set(path, { label: p.name, url: coverUrl(p.cover), rank: -1 });
		}
	if (!cards.size) return home ? null : <p className="text-sm text-muted">{error ? errorText(error) : t.gallery.portraitHint}</p>;
	return (
		<section>
			<Link to="/people" className="mb-3 block text-lg font-bold">
				{t.gallery.myPeople} ›
			</Link>
			<div className={home ? "flex gap-3 overflow-x-auto pb-2" : "grid grid-cols-3 gap-3 sm:grid-cols-5 xl:grid-cols-7"}>
				{[...cards]
					.sort((a, b) => b[1].rank - a[1].rank)
					.slice(0, home ? 16 : undefined)
					.map(([path, p]) => (
						<Link key={path} to={path as "/"} className={home ? "w-32 shrink-0 sm:w-44" : "min-w-0"}>
							<div className="grid aspect-[3/4] place-items-center overflow-hidden rounded-2xl bg-surface text-3xl">
								{p.url ? <img src={p.url} alt="" loading="lazy" className="h-full w-full object-cover transition hover:scale-105" /> : p.label[0]}
							</div>
							<div className="mt-2 truncate text-sm font-semibold">{p.label}</div>
						</Link>
					))}
			</div>
		</section>
	);
}
