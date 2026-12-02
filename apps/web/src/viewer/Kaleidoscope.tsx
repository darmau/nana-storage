import { useInfiniteQuery } from "@tanstack/react-query";
import { type CSSProperties, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { errorText } from "../api";
import { t } from "../i18n";
import { type ListSource, listQuery } from "../library/queries";
import { KIND_VIDEO, type TimelineItem, previewUrl } from "../timeline/types";
import { IconClose, IconKaleidoscope, IconPause, IconPlay } from "../ui/icons";
import { useThemeColor } from "../ui/themeColor";

/** 每页 500 条；只在随机池快用完时继续取，最多保留一万条元数据。 */
const MAX_PAGES = 20;
const INITIAL_POOL = 1000;
const UPDATE_MS = 2000;
const FLIP_MS = 900;
const HIDE_CONTROLS_MS = 3000;

interface Rect {
	c: number;
	r: number;
	cs: number;
	rs: number;
}

interface Layout {
	name: string;
	cols: number;
	rows: number;
	rects: Rect[];
}

/** 12×8 的六格拼贴：横图、竖图、全景和近方形区域都有，完整覆盖屏幕。 */
const DESKTOP: Layout = {
	name: "desktop",
	cols: 12,
	rows: 8,
	rects: [
		{ c: 1, r: 1, cs: 5, rs: 5 },
		{ c: 6, r: 1, cs: 4, rs: 3 },
		{ c: 10, r: 1, cs: 3, rs: 4 },
		{ c: 6, r: 4, cs: 4, rs: 5 },
		{ c: 10, r: 5, cs: 3, rs: 4 },
		{ c: 1, r: 6, cs: 5, rs: 3 },
	],
};

const ratioOf = (item: TimelineItem) => item[1] / Math.max(1, item[2]);
const shuffle = <T,>(items: T[]): T[] => {
	const result = [...items];
	for (let i = result.length - 1; i > 0; i--) {
		const j = Math.floor(Math.random() * (i + 1));
		[result[i], result[j]] = [result[j]!, result[i]!];
	}
	return result;
};

function preload(item: TimelineItem): Promise<void> {
	const img = new Image();
	img.src = previewUrl(item[0], item[7]);
	return img.decode().catch(() => undefined);
}

function useReducedMotion() {
	const [reduced, setReduced] = useState(() => window.matchMedia("(prefers-reduced-motion: reduce)").matches);
	useEffect(() => {
		const media = window.matchMedia("(prefers-reduced-motion: reduce)");
		const change = () => setReduced(media.matches);
		media.addEventListener("change", change);
		return () => media.removeEventListener("change", change);
	}, []);
	return reduced;
}

export function Kaleidoscope({ source, onClose }: { source: ListSource; onClose: () => void }) {
	const query = useInfiniteQuery(listQuery(source));
	const photos = useMemo<TimelineItem[]>(
		() => query.data?.pages.flatMap((p) => p.items).filter((item) => item[3] !== KIND_VIDEO) ?? [],
		[query.data],
	);
	const [playing, setPlaying] = useState(true);
	const [poolLow, setPoolLow] = useState(false);
	const [viewport, setViewport] = useState({ width: window.innerWidth, height: window.innerHeight });
	const root = useRef<HTMLDivElement>(null);
	const closeRef = useRef(onClose);
	closeRef.current = onClose;
	useThemeColor("#090a0c");

	const layout = DESKTOP;
	const layoutRatios = useMemo(
		() =>
			layout.rects.map((rect) => {
				const w = (rect.cs / layout.cols) * viewport.width;
				const h = (rect.rs / layout.rows) * viewport.height;
				return w / Math.max(1, h);
			}),
		[layout, viewport],
	);

	// 全局每两秒只翻一格；六格洗牌后轮流更新，一轮内每格恰好出现一次。
	const [pulse, setPulse] = useState({ slot: 0, serial: 0 });
	const slotDeck = useRef<number[]>([]);
	useEffect(() => {
		if (!playing || photos.length < 2) return;
		const timer = setInterval(() => {
			if (!slotDeck.current.length) slotDeck.current = shuffle(layout.rects.map((_, index) => index));
			const slot = slotDeck.current.pop()!;
			setPulse((current) => ({ slot, serial: current.serial + 1 }));
		}, UPDATE_MS);
		return () => clearInterval(timer);
	}, [playing, photos.length > 1, layout]);

	// ------------------------------------------------------------- 随机池：不重复，按格子比例选图
	const photosRef = useRef(photos);
	photosRef.current = photos;
	const photoMap = useRef(new Map<string, TimelineItem>());
	photoMap.current = new Map(photos.map((item) => [item[0], item]));
	const deck = useRef<string[]>([]);
	const visible = useRef(new Map<string, string>());

	useEffect(() => {
		const ids = new Set(photos.map((item) => item[0]));
		const known = new Set(deck.current);
		deck.current = [...deck.current.filter((id) => ids.has(id)), ...shuffle(photos.filter((item) => !known.has(item[0])).map((item) => item[0]))];
	}, [photos]);

	/** 从随机队列前 40 张里挑比例最接近的，仍保留随机性，同时尽量少裁切。 */
	const acquire = useCallback((key: string, preferredRatio: number): TimelineItem | null => {
		const all = photosRef.current;
		if (!all.length) return null;
		const occupied = new Set(visible.current.values());
		let candidates = deck.current.filter((id) => !occupied.has(id) && photoMap.current.has(id));
		if (!candidates.length) {
			const available = all.filter((item) => !occupied.has(item[0]));
			candidates = shuffle((available.length ? available : all).map((item) => item[0]));
		}

		let best = 0;
		let bestScore = Number.POSITIVE_INFINITY;
		for (let i = 0; i < Math.min(40, candidates.length); i++) {
			const item = photoMap.current.get(candidates[i]!);
			if (!item) continue;
			// 对数比例同时衡量横竖和裁切程度；少量随机扰动避免形成固定轮换。
			const score = Math.abs(Math.log(ratioOf(item) / preferredRatio)) + Math.random() * 0.3;
			if (score < bestScore) {
				best = i;
				bestScore = score;
			}
		}
		const id = candidates[best]!;
		deck.current = deck.current.filter((candidate) => candidate !== id);
		const previous = visible.current.get(key);
		if (previous && previous !== id && photoMap.current.has(previous)) {
			const at = Math.min(deck.current.length, 30 + Math.floor(Math.random() * 60));
			deck.current.splice(at, 0, previous);
		}
		visible.current.set(key, id);
		if (deck.current.length < 80) setPoolLow(true);
		return photoMap.current.get(id) ?? null;
	}, []);

	const release = useCallback((key: string) => {
		const id = visible.current.get(key);
		visible.current.delete(key);
		if (id && photoMap.current.has(id) && !deck.current.includes(id)) deck.current.push(id);
	}, []);

	// 首批多取一页，让随机范围不只局限于最近 500 张；之后队列快空了再继续。
	useEffect(() => {
		if (!query.hasNextPage || query.isFetchingNextPage || query.isError || (query.data?.pages.length ?? 0) >= MAX_PAGES) return;
		if (photos.length < INITIAL_POOL || poolLow) {
			setPoolLow(false);
			void query.fetchNextPage();
		}
	}, [photos.length, poolLow, query.hasNextPage, query.isFetchingNextPage, query.isError, query.data?.pages.length, query.fetchNextPage]);

	// ------------------------------------------------------------- 全屏、防休眠、窗口尺寸
	useLayoutEffect(() => {
		// 手机没有入口；桌面全屏后旋转到手机宽度也直接退出。
		if (window.innerWidth < 640) {
			closeRef.current();
			return;
		}
		const el = root.current;
		let entered = false;
		const change = () => {
			if (document.fullscreenElement === el) entered = true;
			else if (entered) closeRef.current();
		};
		document.addEventListener("fullscreenchange", change);
		el?.requestFullscreen?.().catch(() => undefined);
		const previousOverflow = document.body.style.overflow;
		document.body.style.overflow = "hidden";
		return () => {
			document.removeEventListener("fullscreenchange", change);
			if (document.fullscreenElement === el) void document.exitFullscreen().catch(() => undefined);
			document.body.style.overflow = previousOverflow;
		};
	}, []);

	useEffect(() => {
		const resize = () => {
			const next = { width: window.innerWidth, height: window.innerHeight };
			setViewport(next);
			if (next.width < 640) closeRef.current();
		};
		window.addEventListener("resize", resize);
		return () => window.removeEventListener("resize", resize);
	}, []);

	useEffect(() => {
		if (!playing || !("wakeLock" in navigator)) return;
		let lock: WakeLockSentinel | null = null;
		let released = false;
		const acquireLock = () => {
			if (document.visibilityState !== "visible") return;
			void navigator.wakeLock.request("screen").then(
				(value) => (released ? void value.release() : (lock = value)),
				() => undefined,
			);
		};
		acquireLock();
		document.addEventListener("visibilitychange", acquireLock);
		return () => {
			released = true;
			document.removeEventListener("visibilitychange", acquireLock);
			void lock?.release();
		};
	}, [playing]);

	// ------------------------------------------------------------- 控制栏与键盘
	const [controls, setControls] = useState(true);
	const hideTimer = useRef<ReturnType<typeof setTimeout>>(undefined);
	const poke = useCallback(() => {
		setControls(true);
		clearTimeout(hideTimer.current);
		hideTimer.current = setTimeout(() => setControls(false), HIDE_CONTROLS_MS);
	}, []);
	useEffect(() => {
		poke();
		return () => clearTimeout(hideTimer.current);
	}, [poke]);
	useEffect(() => {
		const key = (event: KeyboardEvent) => {
			if (event.key === "Escape") onClose();
			else if (event.key === " " && !(event.target as HTMLElement).closest("button, select, input")) {
				event.preventDefault();
				setPlaying((value) => !value);
				poke();
			}
		};
		window.addEventListener("keydown", key);
		return () => window.removeEventListener("keydown", key);
	}, [onClose, poke]);

	const loadedAll = query.isSuccess && !query.hasNextPage;
	const empty = loadedAll && photos.length === 0;
	const controlsVisible = controls || !playing;
	return (
		<div
			ref={root}
			className={`theme-dark fixed inset-0 z-50 select-none overflow-hidden bg-[#090a0c] text-fg ${controlsVisible ? "" : "cursor-none"}`}
			role="dialog"
			aria-modal="true"
			aria-label={t.kaleidoscope.dialog}
			onPointerMove={(event) => event.pointerType === "mouse" && poke()}
			onClick={(event) => {
				if (!(event.target as HTMLElement).closest("button")) {
					if (controls) setControls(false);
					else poke();
				}
			}}
		>
			<div
				className="absolute inset-0 grid gap-1.5 p-1.5 sm:gap-2 sm:p-2"
				style={{
					gridTemplateColumns: `repeat(${layout.cols}, minmax(0, 1fr))`,
					gridTemplateRows: `repeat(${layout.rows}, minmax(0, 1fr))`,
				}}
			>
				{layout.rects.map((rect, index) => (
					<div
						key={`${layout.name}-${index}`}
						className="min-h-0 min-w-0"
						style={{ gridColumn: `${rect.c} / span ${rect.cs}`, gridRow: `${rect.r} / span ${rect.rs}` }}
					>
						<KaleidoscopeTile
							slotKey={`${layout.name}-${index}`}
							updateSignal={pulse.slot === index ? pulse.serial : 0}
							preferredRatio={layoutRatios[index]!}
							ready={photos.length > 0}
							playing={playing}
							acquire={acquire}
							release={release}
						/>
					</div>
				))}
			</div>

			{(empty || (query.isError && !photos.length)) && (
				<div className="absolute inset-0 z-10 flex items-center justify-center bg-[#090a0c] px-6 text-center text-sm text-muted">
					{query.isError ? t.common.loadFailed(errorText(query.error)) : t.kaleidoscope.empty}
				</div>
			)}

			<div className={`transition-opacity duration-200 ${controlsVisible ? "opacity-100" : "pointer-events-none opacity-0"}`}>
				<div className="absolute inset-x-0 top-0 z-20 flex items-center bg-gradient-to-b from-black/70 to-transparent pb-10 pl-[max(0.75rem,var(--safe-left))] pr-[max(0.75rem,var(--safe-right))] pt-[max(0.75rem,var(--safe-top))]">
					<IconKaleidoscope size={22} className="ml-2 shrink-0" />
					<div className="ml-2 min-w-0">
						<p className="text-sm font-semibold">{t.kaleidoscope.dialog}</p>
						{photos.length > 0 && <p className="text-xs text-muted">{t.kaleidoscope.count(photos.length, !loadedAll)}</p>}
					</div>
					<button
						type="button"
						className="icon-btn ml-auto bg-black/20 hover:!bg-white/15"
						aria-label={playing ? t.kaleidoscope.pause : t.kaleidoscope.play}
						title={playing ? t.kaleidoscope.pauseTitle : t.kaleidoscope.playTitle}
						onClick={() => {
							setPlaying((value) => !value);
							poke();
						}}
					>
						{playing ? <IconPause size={22} /> : <IconPlay size={22} />}
					</button>
					<button
						type="button"
						className="icon-btn ml-1 bg-black/20 hover:!bg-white/15"
						aria-label={t.kaleidoscope.exit}
						title={t.kaleidoscope.exitTitle}
						onClick={onClose}
					>
						<IconClose size={24} />
					</button>
				</div>
			</div>
		</div>
	);
}

interface TileControllerProps {
	slotKey: string;
	updateSignal: number;
	preferredRatio: number;
	ready: boolean;
	playing: boolean;
	acquire: (key: string, ratio: number) => TimelineItem | null;
	release: (key: string) => void;
}

/** 只响应全局调度发给本格的信号；先下载并解码，再换图。 */
function KaleidoscopeTile({ slotKey, updateSignal, preferredRatio, ready, playing, acquire, release }: TileControllerProps) {
	const [photo, setPhoto] = useState<TimelineItem | null>(null);
	const photoRef = useRef<TimelineItem | null>(null);
	photoRef.current = photo;
	const handledSignal = useRef(0);

	useEffect(() => {
		if (photo || !ready) return;
		let alive = true;
		const next = acquire(slotKey, preferredRatio);
		if (next) void preload(next).then(() => alive && setPhoto(next));
		return () => {
			alive = false;
		};
	}, [photo, ready, slotKey, preferredRatio, acquire]);

	useEffect(() => () => release(slotKey), [release, slotKey]);

	useEffect(() => {
		if (!updateSignal || handledSignal.current === updateSignal) return;
		handledSignal.current = updateSignal;
		if (!ready || !playing || !photoRef.current) return;
		let alive = true;
		const next = acquire(slotKey, preferredRatio);
		if (next && next[0] !== photoRef.current[0]) {
			void preload(next).then(() => alive && setPhoto(next));
		}
		return () => {
			alive = false;
		};
	}, [updateSignal, ready, playing, slotKey, preferredRatio, acquire]);

	return <FlipTile photo={photo} />;
}

/** 两个图片面组成立方体相邻面；一面转走时，下一张从另一侧进入。 */
function FlipTile({ photo }: { photo: TimelineItem | null }) {
	const [current, setCurrent] = useState<TimelineItem | null>(photo);
	const [incoming, setIncoming] = useState<TimelineItem | null>(null);
	const [active, setActive] = useState(false);
	const [axis, setAxis] = useState<"X" | "Y">("X");
	const [depth, setDepth] = useState(300);
	const currentRef = useRef<TimelineItem | null>(photo);
	const host = useRef<HTMLDivElement>(null);
	const reducedMotion = useReducedMotion();

	useLayoutEffect(() => {
		const el = host.current;
		if (!el) return;
		const measure = () => setDepth(axis === "X" ? el.clientHeight : el.clientWidth);
		measure();
		const observer = new ResizeObserver(measure);
		observer.observe(el);
		return () => observer.disconnect();
	}, [axis]);

	useEffect(() => {
		if (!photo || currentRef.current?.[0] === photo[0]) return;
		if (!currentRef.current || reducedMotion) {
			currentRef.current = photo;
			setCurrent(photo);
			setIncoming(null);
			setActive(false);
			return;
		}
		setAxis(Math.random() > 0.5 ? "X" : "Y");
		setIncoming(photo);
		setActive(false);
		let second = 0;
		const first = requestAnimationFrame(() => {
			second = requestAnimationFrame(() => setActive(true));
		});
		return () => {
			cancelAnimationFrame(first);
			cancelAnimationFrame(second);
		};
	}, [photo, reducedMotion]);

	const finish = useCallback(() => {
		if (!incoming) return;
		currentRef.current = incoming;
		setCurrent(incoming);
		setIncoming(null);
		setActive(false);
	}, [incoming]);

	useEffect(() => {
		if (!active || !incoming) return;
		const fallback = setTimeout(finish, FLIP_MS + 120);
		return () => clearTimeout(fallback);
	}, [active, incoming, finish]);

	const half = Math.max(1, depth / 2);
	const cubeStyle: CSSProperties = {
		transformStyle: "preserve-3d",
		transform: `translateZ(${-half}px) rotate${axis}(${active ? -90 : 0}deg)`,
		transition: incoming && active && !reducedMotion ? `transform ${FLIP_MS}ms cubic-bezier(0.65, 0, 0.35, 1)` : "none",
	};
	const faceStyle = (next: boolean): CSSProperties => ({
		backfaceVisibility: "hidden",
		transform: next ? `rotate${axis}(90deg) translateZ(${half}px)` : `translateZ(${half}px)`,
	});

	return (
		<div ref={host} className="h-full w-full overflow-hidden rounded-[3px] bg-[#17191d] [perspective:1400px]">
			{current ? (
				<div className="relative h-full w-full" style={cubeStyle} onTransitionEnd={(event) => event.propertyName === "transform" && finish()}>
					<TileImage item={current} style={faceStyle(false)} />
					{incoming && <TileImage item={incoming} style={faceStyle(true)} />}
				</div>
			) : (
				<div className="h-full w-full animate-pulse bg-[#17191d]" />
			)}
		</div>
	);
}

function TileImage({ item, style }: { item: TimelineItem; style: CSSProperties }) {
	return (
		<img
			src={previewUrl(item[0], item[7])}
			alt=""
			draggable={false}
			className="absolute inset-0 h-full w-full object-contain"
			style={style}
		/>
	);
}
