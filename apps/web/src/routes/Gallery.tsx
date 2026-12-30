import { useQuery } from "@tanstack/react-query";
import { Link, useParams, useSearch, useNavigate } from "@tanstack/react-router";
import { useMemo, useState } from "react";
import { api, errorText } from "../api";
import { t } from "../i18n";
import { LibraryList } from "../library/LibraryList";
import { coverUrl, folderTreeQuery, type Page } from "../library/queries";
import { previewUrl, thumbUrl } from "../timeline/types";
import { IconPlay, IconShuffle } from "../ui/icons";
import { useDocumentTitle } from "../ui/title";
import { Bookmark, RecognitionLinks, PortraitShelf, portraitsQuery, visitsQuery } from "./GalleryState";
import { SlideshowButton } from "./LibraryPages";

const daily = () => {
	const d = new Date();
	return d.getFullYear() * 10000 + (d.getMonth() + 1) * 100 + d.getDate();
};
const seed = () => Math.floor(Math.random() * 4294967295);
const mix = (value: number, mode: string) => "/gallery/mix/assets?seed=" + value + "&mode=" + mode;
type Batch = { folder: string | null; label: string | null; asset: string; rev: number; earliest: number; latest: number; total: number };
type Mix = Page & { folders: (string | null)[] };
const browse = t.gallery.browse;
const home = t.gallery.home;
const photoClass = "h-full w-full object-cover transition duration-500 group-hover:scale-[1.035]";
const rail = "flex gap-3 overflow-x-auto pb-2";
const card = "group w-44 shrink-0 sm:w-60";
const frame = "aspect-[3/2] overflow-hidden rounded-2xl bg-surface";
const heading = "mb-3 flex items-center justify-between text-lg font-bold";
const next = t.gallery.shuffleAgain;

function useFolderLabels() {
	const { data } = useQuery(folderTreeQuery);
	return useMemo(() => {
		const lookup = new Map(data?.items.map((x) => [x.id, x]));
		return (id?: string | null) => {
			const folder = id ? lookup.get(id) : null;
			const parent = folder?.parent_id ? lookup.get(folder.parent_id) : null;
			return parent ? parent.name + " / " + folder?.name : folder?.name;
		};
	}, [data]);
}
let featureDay = daily(),
	featureSeed = featureDay;
function featureTile(index: number, count: number) {
	if (count === 1) return "col-span-full row-span-3 sm:row-span-2";
	if (index === 0) return "col-span-2 row-start-2 row-span-2 sm:row-start-1";
	const mobile = index > 2 ? "hidden sm:block " : count === 2 ? "col-span-2 " : "";
	if (count === 2) return mobile + "sm:col-span-3 sm:row-span-2";
	if (count === 3 || (count === 4 && index === 3)) return mobile + "sm:col-span-3";
	if ((count <= 5 && index % 2 === 1) || (count === 6 && index === 4)) return mobile + "sm:col-span-2";
	return mobile;
}

function Feature() {
	const [value, set] = useState(() => (featureDay === daily() ? featureSeed : daily()));
	const { data, error, isFetching } = useQuery({
		queryKey: ["gallery", "feature", value],
		queryFn: () => api<Mix>(mix(value, "balanced")),
		staleTime: 300000,
	});
	const folderLabel = useFolderLabels();
	const [previous, remember] = useState<string | null>();
	const folder = data?.folders.find((x) => x && x !== previous) ?? data?.folders.find(Boolean);
	const label = folderLabel(folder);
	const group = useQuery({
		queryKey: ["gallery", "featureFolder", folder],
		queryFn: () => api<Page>("/folders/" + folder + "/assets"),
		enabled: !!folder,
	});
	if (error) return <p className="text-danger">{errorText(error)}</p>;
	if (!data) return <div className="h-80 animate-pulse rounded-3xl bg-surface" />;
	if (!data.items.length) return <div className="rounded-3xl bg-surface p-12 text-center">{t.gallery.empty}</div>;
	const useFolder = !!folder && !!group.data?.items.length;
	const pool = (useFolder ? group.data! : data).items;
	const limit = 7;
	const items = pool.length <= limit ? pool : Array.from({ length: limit }, (_, i) => pool[(value + Math.floor((i * pool.length) / limit)) % pool.length]!);
	const target = useFolder ? "/folders/" + folder : "/shuffle";
	const search = useFolder ? {} : { seed: value, mode: "balanced" };
	return (
		<section className="relative isolate overflow-hidden rounded-3xl bg-surface">
			<div className="grid h-[clamp(320px,40vw,550px)] grid-cols-2 grid-rows-3 gap-1 sm:grid-cols-5 sm:grid-rows-2">
				{items.map((it, i) => (
					<Link
						key={it[0]}
						to={target as "/"}
						search={{ ...search, a: it[0] }}
						aria-label={t.gallery.viewPhoto + " " + (i + 1)}
						className={"group min-h-0 overflow-hidden " + featureTile(i, items.length)}
					>
						<img
							alt=""
							src={i ? thumbUrl(it[0], it[7]) : previewUrl(it[0], it[7])}
							onError={(e) => {
								if (!i && !e.currentTarget.src.includes("/thumb?")) e.currentTarget.src = thumbUrl(it[0], it[7]);
							}}
							className={photoClass + " object-[50%_35%]"}
						/>
					</Link>
				))}
			</div>
			<div className="pointer-events-none absolute inset-0 bg-gradient-to-t from-black/75 via-transparent to-transparent" />
			<div className="absolute inset-x-5 bottom-5 flex items-end justify-between gap-3 text-white sm:inset-x-8 sm:bottom-8">
				<div className="min-w-0">
					<p className="mb-2 text-xs font-medium tracking-widest">{t.gallery.todayPick}</p>
					<Link to={target as "/"} search={search} className="block truncate text-3xl font-bold sm:text-4xl">
						{label || browse}
					</Link>
					<Link
						to={target as "/"}
						search={{ ...search, a: items[0]![0] }}
						className="mt-5 inline-flex items-center gap-2 rounded-full bg-white px-5 py-2.5 text-sm font-semibold text-black"
					>
						<IconPlay size={16} />
						{t.gallery.startViewing}
					</Link>
				</div>
				<button
					className="flex shrink-0 items-center gap-2 rounded-full bg-black/40 px-4 py-2.5 text-sm backdrop-blur"
					disabled={isFetching}
					onClick={() => {
						remember(folder);
						featureDay = daily();
						featureSeed = seed();
						set(featureSeed);
					}}
				>
					<IconShuffle size={17} />
					{next}
				</button>
			</div>
		</section>
	);
}

function Recent() {
	const folderLabel = useFolderLabels();
	const { data, error } = useQuery({ queryKey: ["gallery", "recent"], queryFn: () => api<Batch[]>("/gallery/recent") });
	if (error) return <p className="text-danger">{errorText(error)}</p>;
	if (!data?.length) return null;
	return (
		<section>
			<Link to="/recent" className={heading}>
				{t.gallery.newArrivals} ›<span className="text-xs font-normal text-muted">{t.gallery.recentHint}</span>
			</Link>
			<div className={rail}>
				{data.map((b) => (
					<Link key={b.folder ?? "root"} className={card} to="/batch" search={{ folder: b.folder ?? "", since: b.earliest, until: b.latest }}>
						<div className={frame}>
							<img alt="" loading="lazy" className={photoClass} src={thumbUrl(b.asset, b.rev)} />
						</div>
						<p className="mt-2 truncate text-sm font-semibold">
							{folderLabel(b.folder) || b.label || t.gallery.root} · {b.total}
						</p>
					</Link>
				))}
			</div>
		</section>
	);
}

export function Gallery() {
	useDocumentTitle(home);
	const visits = useQuery(visitsQuery).data ?? [];
	const [old, setOld] = useState(daily);
	const [feed] = useState(seed);
	const sample = useQuery({ queryKey: ["gallery", "preview", feed], queryFn: () => api<Page>(mix(feed, "balanced")) });
	const past = useQuery({ queryKey: ["gallery", "old", old], queryFn: () => api<Page>(mix(old, "old")) });
	const history = visits.filter((v) => v.asset).sort((a, b) => b.visited - a.visited);
	return (
		<div className="mx-auto max-w-[1640px] space-y-8 pb-6">
			<Feature />
			<PortraitShelf home />
			{[true, false].map((pinned) => {
				const rows = pinned ? visits.filter((v) => v.pinned) : history.slice(0, 8);
				if (!rows.length) return null;
				return (
					<section key={String(pinned)}>
						<h2 className={heading}>{pinned ? t.gallery.pinned : t.gallery.continueViewing}</h2>
						<div className={rail}>
							{rows.map((v) => (
								<Link key={v.path} className={card} to={v.path as "/"} search={pinned ? {} : { a: v.asset! }}>
									<div className={frame + " grid place-items-center"}>
										{v.asset ? <img className={photoClass} src={thumbUrl(v.asset, v.rev)} loading="lazy" alt="" /> : "★"}
									</div>
									<p className="mt-2 truncate text-sm font-semibold">{v.label}</p>
								</Link>
							))}
						</div>
					</section>
				);
			})}
			{history.some((v) => Date.now() - v.visited > 30 * 86400000) && (
				<section>
					<h2 className={heading}>{t.gallery.rediscover}</h2>
					<div className={rail}>
						{history
							.filter((v) => Date.now() - v.visited > 30 * 86400000)
							.slice(-8)
							.map((v) => (
								<Link key={v.path} className={card} to={v.path as "/"}>
									<div className={frame}>
										<img className={photoClass} src={thumbUrl(v.asset!, v.rev)} loading="lazy" alt="" />
									</div>
									<p className="mt-2 truncate text-sm">{v.label}</p>
								</Link>
							))}
					</div>
				</section>
			)}
			<Recent />
			{!!past.data?.items.length && (
				<section>
					<div className={heading}>
						<h2>{t.gallery.old}</h2>
						<button className="btn" onClick={() => setOld(seed())}>
							<IconShuffle size={16} />
							{next}
						</button>
					</div>
					<div className={rail}>
						{past.data.items.slice(0, 10).map((it) => (
							<Link
								className="group aspect-[3/4] w-36 shrink-0 overflow-hidden rounded-2xl sm:w-52"
								key={it[0]}
								to="/shuffle"
								search={{ seed: old, mode: "old", a: it[0] }}
								aria-label={t.gallery.viewPhoto}
							>
								<img className={photoClass} loading="lazy" alt="" src={thumbUrl(it[0], it[7])} />
							</Link>
						))}
					</div>
				</section>
			)}
			<section>
				<h2 className={heading}>{browse}</h2>
				<div className="columns-2 gap-2 sm:columns-3 xl:columns-5">
					{sample.data?.items.slice(0, 48).map((it) => (
						<Link
							key={it[0]}
							className="group mb-2 block overflow-hidden rounded-xl"
							to="/shuffle"
							search={{ seed: feed, mode: "balanced", a: it[0] }}
							aria-label={t.gallery.viewPhoto}
						>
							<img className={photoClass} style={{ aspectRatio: it[1] + "/" + it[2] }} loading="lazy" alt="" src={thumbUrl(it[0], it[7])} />
						</Link>
					))}
				</div>
			</section>
			<Link
				to="/shuffle"
				search={{ seed: feed, mode: "balanced" }}
				className="flex items-center justify-center gap-3 rounded-2xl bg-surface py-6 font-semibold hover:bg-surface-2"
			>
				<IconShuffle />
				{browse}
			</Link>
		</div>
	);
}

export function Shuffle() {
	const { seed: value, mode } = useSearch({ from: "/shuffle" });
	const navigate = useNavigate();
	const [initial] = useState(seed);
	const key = value ?? initial;
	const portraits = useQuery(portraitsQuery);
	const people = [...new Map(portraits.data?.filter((p) => p.folder || p.manual).map((p) => [p.id, p])).values()];
	const person = mode === "person" ? people[key % people.length] : undefined;
	const source = person
		? { key: ["portrait", person.id, "all"], path: "/gallery/portraits/" + person.id + "/assets?filter=all" }
		: { key: ["mix", key, mode], path: mix(key, mode ?? "balanced") };
	useDocumentTitle(browse);
	return (
		<div className="space-y-5">
			<div className="flex flex-wrap items-center gap-2">
				<h1 className="page-title mr-auto">{browse}</h1>
				<select
					className="rounded-full bg-surface px-3 py-2 text-sm"
					aria-label={browse}
					value={mode ?? "balanced"}
					onChange={(e) => void navigate({ to: "/shuffle", search: { mode: e.target.value, seed: seed() } })}
				>
					<option value="balanced">{t.gallery.variedFolders}</option>
					{!!people.length && <option value="person">{t.gallery.randomPerson}</option>}
					<option value="all">{t.gallery.randomPhotos}</option>
					<option value="old">{t.gallery.old}</option>
				</select>
				<SlideshowButton source={source} />
				<button className="btn" onClick={() => void navigate({ to: "/shuffle", search: { mode, seed: seed() } })}>
					<IconShuffle size={16} />
					{next}
				</button>
			</div>
			{person && (
				<Link className="block text-lg font-bold" to="/portraits/$id" params={{ id: person.id }}>
					{person.name} ›
				</Link>
			)}
			<LibraryList key={source.path} source={source} context={{ kind: "library" }} groupByDay={false} empty={t.recent.empty} />
		</div>
	);
}
export function BatchPage() {
	const { folder, since, until } = useSearch({ from: "/batch" });
	const title = t.gallery.newArrivals;
	useDocumentTitle(title);
	const path = "/gallery/batch/assets?folder=" + encodeURIComponent(folder ?? "") + "&since=" + since + "&until=" + until;
	return (
		<div className="space-y-5">
			<h1 className="page-title">{title}</h1>
			<LibraryList key={path} source={{ key: [path], path }} context={{ kind: "library" }} groupByDay={false} empty={t.recent.empty} />
		</div>
	);
}

export function PortraitPage() {
	const { id } = useParams({ from: "/portraits/$id" });
	const { data, error } = useQuery(portraitsQuery);
	const links = data?.filter((x) => x.id === id);
	const label = links?.[0]?.name;
	const [selectedFilter, set] = useState("all");
	const filter = selectedFilter === "candidates" && !links?.[0]?.sources.length ? "all" : selectedFilter;
	const source = { key: ["portrait", id, filter], path: "/gallery/portraits/" + id + "/assets?filter=" + filter };
	useDocumentTitle(label);
	if (error) return <p>{errorText(error)}</p>;
	if (!label) return <Link to="/people">{t.people.title} ›</Link>;
	return (
		<div className="space-y-5">
			<div className="flex items-center gap-3">
				<Link to="/people" className="text-muted">
					{t.people.title} ›
				</Link>
				<h1 className="page-title mr-auto truncate">{label}</h1>
				{filter !== "removed" && filter !== "candidates" && <Bookmark source={source} label={label} />}
				<SlideshowButton source={source} />
			</div>
			<div className={rail}>
				{links?.map((p) => {
					const image = coverUrl(p.cover ?? p.sample);
					return (
						p.folder && (
							<Link
								key={p.folder}
								className="group relative aspect-[5/3] w-64 shrink-0 overflow-hidden rounded-2xl bg-surface sm:w-80"
								to="/folders/$folderId"
								params={{ folderId: p.folder }}
							>
								{image && <img className={photoClass} src={image} alt="" />}
								<span className="absolute inset-x-0 bottom-0 truncate bg-gradient-to-t from-black/80 to-transparent p-4 pt-12 font-semibold text-white">
									{p.label} ›
								</span>
							</Link>
						)
					);
				})}
			</div>
			<RecognitionLinks portrait={id} sources={links?.[0]?.sources ?? []} />
			<div className="flex flex-wrap gap-2">
				{[
					["all", t.nav.photos],
					["liked", t.favorites.title],
					["videos", t.gallery.videos],
					...(links?.[0]?.sources?.length ? [["candidates", t.gallery.candidates]] : []),
					["removed", t.gallery.removed],
				].map(([k, v]) => (
					<button className={filter === k ? "btn-primary" : "btn"} key={k} onClick={() => set(k!)}>
						{v}
					</button>
				))}
			</div>
			{filter === "candidates" && <p className="text-sm text-muted">{t.gallery.reviewHint}</p>}
			<LibraryList
				key={source.path}
				source={source}
				context={{ kind: "library", portrait: id, view: filter }}
				empty={filter === "candidates" ? t.gallery.noCandidates : t.gallery.noPhotos}
			/>
		</div>
	);
}
