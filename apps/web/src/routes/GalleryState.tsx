import { Modal } from "../library/Modal";
import { confirmDialog } from "../ui/confirm";
import { type QueryClient, type InfiniteData, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link, useRouterState, useSearch } from "@tanstack/react-router";
import { useEffect, useState } from "react";
import { api, errorText } from "../api";
import { t } from "../i18n";
import { coverUrl, type ListSource, type Page } from "../library/queries";

export type Visit = { path: string; label: string; asset: string | null; rev: number; position: number; visited: number; visits: number; pinned: number };
export const visitsQuery = { queryKey: ["gallery", "visits"], queryFn: () => api<Visit[]>("/gallery/visits"), staleTime: 30000 };
type Portrait = {
	sources: string[];
	manual: string | null;
	id: string;
	name: string;
	folder: string | null;
	label: string;
	cover: string | null;
	sample: string | null;
	recursive: number;
};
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

type Recognition = { id: string; name: string; cover: string | null; linked: string | null };
const recognizedQuery = { queryKey: ["gallery", "suggestions"], queryFn: () => api<Recognition[]>("/gallery/suggestions") };
export async function editPortrait(qc: QueryClient, json: object) {
	const result = await api<{ id: string }>("/gallery/portraits", { method: "POST", json });
	for (const queryKey of [
		["gallery", "portraits"],
		["gallery", "suggestions"],
		["gallery", "visits"],
		["list", "portrait"],
	])
		void qc.invalidateQueries({ queryKey });
	return result;
}

export function PortraitPicker({
	folder,
	assets,
	source,
	onClose,
	onDone,
}: {
	folder?: { id: string; name: string };
	assets?: string[];
	source?: string;
	onClose: () => void;
	onDone?: () => void;
}) {
	const qc = useQueryClient();
	const { data, error } = useQuery(portraitsQuery);
	const groups = useQuery(recognizedQuery);
	const [q, setQ] = useState("");
	const [recursive, setRecursive] = useState(true);
	const change = useMutation({
		mutationFn: (target: object) => editPortrait(qc, { folder: folder?.id, assets, recursive, portrait: source, ...target }),
		onSuccess: () => {
			onDone?.();
			onClose();
		},
	});
	const matches = (name: string) => name.toLowerCase().includes(q.trim().toLowerCase());
	const linked = new Set(data?.filter((x) => folder && x.folder === folder.id).map((x) => x.id));
	const list = source ? [] : [...new Map(data?.map((x) => [x.id, x])).values()].filter((p) => matches(p.name));
	const faces = groups.data?.filter((p) => !p.linked && matches(p.name)) ?? [];
	const name = q.trim() || folder?.name || "";
	const exact = (p: { name: string }) => p.name.toLowerCase() === name.toLowerCase();
	list.sort((a, b) => Number(exact(b)) - Number(exact(a)));
	faces.sort((a, b) => Number(exact(b)) - Number(exact(a)));
	const row = (key: string, label: string, cover: string | null, action: object, disabled = false) => (
		<button
			type="button"
			key={key}
			className="flex w-full items-center gap-3 rounded-xl p-2 text-left hover:bg-surface disabled:opacity-50"
			disabled={disabled || change.isPending}
			onClick={() => change.mutate(action)}
		>
			{cover ? (
				<img loading="lazy" alt="" src={coverUrl(cover)!} className="h-12 w-12 rounded-lg object-cover" />
			) : (
				<span className="grid h-12 w-12 place-items-center rounded-lg bg-surface">{label[0]}</span>
			)}
			<span className="truncate">{label}</span>
			{disabled && <span className="ml-auto text-xs">{t.gallery.linked}</span>}
		</button>
	);
	return (
		<Modal title={folder ? t.gallery.linkPerson : source ? t.gallery.connectFace : t.gallery.addPhotos} onClose={onClose}>
			<div className="space-y-3">
				<input
					autoFocus
					type="search"
					value={q}
					maxLength={160}
					onChange={(e) => setQ(e.target.value)}
					placeholder={t.gallery.findPerson}
					className="w-full rounded-xl bg-surface px-4 py-3"
				/>
				{folder && (
					<label className="flex items-center gap-2 text-sm">
						<input type="checkbox" checked={recursive} onChange={(e) => setRecursive(e.target.checked)} />
						{t.gallery.includeSubfolders}
					</label>
				)}

				{(error || change.error || groups.error) && <p className="text-danger">{errorText(error || change.error || groups.error)}</p>}
				<div className="max-h-[50dvh] overflow-y-auto" key={q}>
					{list.length > 0 && <h3 className="py-2 text-sm font-bold">{t.gallery.myPeople}</h3>}
					{list.map((p) => row(p.id, p.name, p.cover ?? p.sample ?? p.manual, { portrait: p.id }, linked.has(p.id)))}
					{faces.length > 0 && (
						<>
							<h3 className="py-2 text-sm font-bold">{t.gallery.recognition}</h3>
							<p className="text-sm text-muted">{t.gallery.reviewHint}</p>
						</>
					)}
					{faces.map((p) => row(p.id, p.name, p.cover, { person: p.id }))}
					{!list.length && !faces.length && source && <p className="text-muted">{t.gallery.noCandidates}</p>}
					{!source && name && data && !list.some(exact) && (
						<button className="btn mt-3 max-w-full" disabled={change.isPending} onClick={() => change.mutate({ name })}>
							+ {t.gallery.newPerson} · {name}
						</button>
					)}
				</div>
			</div>
		</Modal>
	);
}

export function FolderPortrait({ folder, label }: { folder: string; label: string }) {
	const { data } = useQuery(portraitsQuery);
	const qc = useQueryClient();
	const [open, setOpen] = useState(false);
	const change = useMutation({ mutationFn: (portrait: string) => editPortrait(qc, { folder, portrait, remove: true }) });
	return (
		<div className="flex flex-wrap items-center gap-3 text-sm">
			{data
				?.filter((p) => p.folder === folder)
				.map((p) => (
					<span key={p.id} className="flex items-center gap-2 rounded-full bg-surface px-3 py-1">
						<Link to="/portraits/$id" params={{ id: p.id }} className="font-medium text-accent-ink">
							{p.name} ›
						</Link>
						<button
							aria-label={t.gallery.unlink + " " + p.name}
							title={t.gallery.unlink}
							disabled={change.isPending}
							onClick={async () => {
								if (await confirmDialog({ title: t.gallery.unlink + " · " + p.name, message: t.gallery.unlinkHint, confirmLabel: t.gallery.unlink }))
									change.mutate(p.id);
							}}
						>
							×
						</button>
					</span>
				))}
			<button className="text-muted hover:text-fg" onClick={() => setOpen(true)}>
				{t.gallery.linkPerson}
			</button>
			{open && <PortraitPicker folder={{ id: folder, name: label }} onClose={() => setOpen(false)} />}
			{change.error && <span className="text-danger">{errorText(change.error)}</span>}
		</div>
	);
}

export function RecognitionLinks({ portrait, sources }: { portrait: string; sources: string[] }) {
	const qc = useQueryClient();
	const [open, setOpen] = useState(false);
	const { data } = useQuery({ ...recognizedQuery, enabled: !!sources.length });
	const change = useMutation({ mutationFn: (person: string) => editPortrait(qc, { portrait, person, remove: true }) });
	return (
		<div className="flex flex-wrap items-center gap-3 text-sm">
			{sources.map((id) => (
				<button key={id} className="btn" disabled={change.isPending} onClick={() => change.mutate(id)}>
					{t.gallery.unlink} · {data?.find((p) => p.id === id)?.name ?? t.gallery.recognition}
				</button>
			))}
			<button className="text-accent-ink" onClick={() => setOpen(true)}>
				{t.gallery.connectFace}
			</button>
			{open && <PortraitPicker source={portrait} onClose={() => setOpen(false)} />}
			{change.error && <span className="text-danger">{errorText(change.error)}</span>}
		</div>
	);
}
export function PortraitShelf({ home = false }: { home?: boolean }) {
	const { data, error } = useQuery(portraitsQuery);
	const visits = useQuery(visitsQuery).data ?? [];
	const [q, setQ] = useState("");
	const cards = new Map<string, { label: string; url: string | null; rank: number }>();
	for (const p of data ?? []) {
		const path = "/portraits/" + p.id,
			v = visits.find((x) => x.path === path);
		const old = cards.get(path);
		cards.set(path, {
			label: p.name,
			url: coverUrl(p.cover) ?? old?.url ?? coverUrl(p.sample) ?? coverUrl(p.manual),
			rank: (v?.visits ?? 0) + (v?.pinned ?? 0) * 100000,
		});
	}
	if (!cards.size) return home ? null : <p className="text-sm text-muted">{error ? errorText(error) : t.gallery.portraitHint}</p>;
	return (
		<section>
			{home ? (
				<Link to="/people" className="mb-3 block text-lg font-bold">
					{t.gallery.myPeople} ›
				</Link>
			) : (
				<input
					type="search"
					className="mb-4 w-full max-w-lg rounded-full bg-surface px-4 py-3"
					placeholder={t.gallery.findPerson}
					value={q}
					onChange={(e) => setQ(e.target.value)}
				/>
			)}
			<div className={home ? "flex gap-3 overflow-x-auto pb-2" : "grid grid-cols-3 gap-3 sm:grid-cols-5 xl:grid-cols-7"}>
				{[...cards]
					.filter(([, p]) => p.label.toLowerCase().includes(q.trim().toLowerCase()))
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
