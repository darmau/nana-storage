import { PrivacyCurtain } from "./ui/PrivacyCurtain";
import { Pins } from "./routes/GalleryState";
import { useQueryClient } from "@tanstack/react-query";
import { Link, redirect, Outlet, createRootRoute, createRoute, createRouter, useNavigate, useRouterState } from "@tanstack/react-router";
import { lazy, Suspense, useEffect, useState } from "react";
import { t } from "./i18n";
import { ContextMenuHost, openMenuAt } from "./ui/ContextMenu";
import { pageTransition } from "./ui/motion";
import { PullToRefresh } from "./ui/PullToRefresh";
import { hideSplash } from "./ui/splash";
import { ConnectionBanner } from "./routes/ConnectionBanner";
import { GuardBanner } from "./routes/GuardBanner";
import { exploreSearch, SearchBox } from "./routes/SearchBox";
import { validateSmartSetSearch } from "./routes/smartSetSearch";
import { TimelinePage, validateTimelineSearch } from "./routes/TimelinePage";
import { FoldersNav } from "./library/FoldersNav";
import { StorageMeter } from "./library/StorageMeter";
import { folderSearch, listSearch } from "./library/TypeFilter";
import { DropUpload, useUploadTarget } from "./upload/DropUpload";
import { PasteUpload } from "./upload/PasteUpload";
import { UploadPanel } from "./upload/UploadPanel";
import { UploadDoneToast } from "./upload/UploadDoneToast";
import { openInstagramImport } from "./upload/instagram";
import { UploadPicker, uploadMenuItems } from "./upload/picker";
import { ProgressRing, UploadWatcher, useUploadProgress } from "./upload/UploadStatus";
import { Kaleidoscope } from "./viewer/Kaleidoscope";
import { useKaleidoscopeSource } from "./viewer/kaleidoscopeScope";
import {
	IconAlbum,
	IconArchive,
	IconChart,
	IconChevronRight,
	IconClock,
	IconShuffle,
	IconSearch,
	IconHome,
	IconFolder,
	IconHeart,
	IconKaleidoscope,
	IconLibrary,
	IconLink,
	IconLogo,
	IconMap,
	IconOrganize,
	IconPeople,
	IconPhotos,
	IconSettings,
	IconSimilar,
	IconTrash,
	IconUpload,
} from "./ui/icons";

const Gallery = lazy(() => import("./routes/Gallery").then((m) => ({ default: m.Gallery })));
const Shuffle = lazy(() => import("./routes/Gallery").then((m) => ({ default: m.Shuffle })));
const BatchPage = lazy(() => import("./routes/Gallery").then((m) => ({ default: m.BatchPage })));
const PortraitPage = lazy(() => import("./routes/Gallery").then((m) => ({ default: m.PortraitPage })));
const BurstPage = lazy(() => import("./routes/BurstPage").then((m) => ({ default: m.BurstPage })));
const LibraryHome = lazy(() => import("./routes/LibraryHome").then((m) => ({ default: m.LibraryHome })));
const SearchPage = lazy(() => import("./routes/SearchPage").then((m) => ({ default: m.SearchPage })));
const AlbumPage = lazy(() => import("./routes/LibraryPages").then((m) => ({ default: m.AlbumPage })));
const AlbumsPage = lazy(() => import("./routes/LibraryPages").then((m) => ({ default: m.AlbumsPage })));
const ArchivePage = lazy(() => import("./routes/LibraryPages").then((m) => ({ default: m.ArchivePage })));
const FavoritesPage = lazy(() => import("./routes/LibraryPages").then((m) => ({ default: m.FavoritesPage })));
const FoldersPage = lazy(() => import("./routes/LibraryPages").then((m) => ({ default: m.FoldersPage })));
const RecentPage = lazy(() => import("./routes/LibraryPages").then((m) => ({ default: m.RecentPage })));
const TrashPage = lazy(() => import("./routes/LibraryPages").then((m) => ({ default: m.TrashPage })));
const StatsPage = lazy(() => import("./routes/StatsPage").then((m) => ({ default: m.StatsPage })));
const PeoplePage = lazy(() => import("./routes/PeoplePages").then((m) => ({ default: m.PeoplePage })));
const PersonPage = lazy(() => import("./routes/PeoplePages").then((m) => ({ default: m.PersonPage })));
const CompressPage = lazy(() => import("./routes/OrganizePages").then((m) => ({ default: m.CompressPage })));
const OrganizePage = lazy(() => import("./routes/OrganizePages").then((m) => ({ default: m.OrganizePage })));
const QualityPage = lazy(() => import("./routes/OrganizePages").then((m) => ({ default: m.QualityPage })));
const DuplicatesPage = lazy(() => import("./routes/DuplicatesPage").then((m) => ({ default: m.DuplicatesPage })));
const LivePhotoPage = lazy(() => import("./routes/LivePhotoPage").then((m) => ({ default: m.LivePhotoPage })));
const SmartSetPage = lazy(() => import("./routes/SmartSetPages").then((m) => ({ default: m.SmartSetPage })));
const SmartSetsPage = lazy(() => import("./routes/SmartSetPages").then((m) => ({ default: m.SmartSetsPage })));
const GuardPage = lazy(() => import("./routes/settings/GuardPage").then((m) => ({ default: m.GuardPage })));
const ProcessingPage = lazy(() => import("./routes/settings/ProcessingPage").then((m) => ({ default: m.ProcessingPage })));
const SettingsLayout = lazy(() => import("./routes/settings/SettingsLayout").then((m) => ({ default: m.SettingsLayout })));
const SettingsOverview = lazy(() => import("./routes/settings/SettingsOverview").then((m) => ({ default: m.SettingsOverview })));
const StacksPage = lazy(() => import("./routes/settings/StacksPage").then((m) => ({ default: m.StacksPage })));

const under = (pathname: string, p: string) => pathname === p || pathname.startsWith(`${p}/`);

/**
 * 外壳：
 *  - 桌面（md 以上）：顶栏（搜索框、上传、设置）+ 左侧固定侧边栏，内容随窗口滚动（时间线的虚拟化依赖窗口滚动）。
 *  - 移动端：精简顶栏 + 底部五个标签（首页 / 人物 / 随机 / 文件夹 / 喜欢）。
 * 尺寸都来自 styles.css 里的 --header-h / --sidebar-w / --tabbar-h，地图页、拖动条、操作栏按这些变量避让。
 */
function Layout() {
	const pathname = useRouterState({ select: (s) => s.location.pathname });
	// “上传”弹出两项菜单，直接打开系统的选择器：在某个文件夹里传到这个文件夹，其他页面传到根目录
	const uploadTarget = useUploadTarget();
	const qc = useQueryClient();
	const navigate = useNavigate();
	// 外加“从 Instagram 导入”：只放在顶栏，图片固定存进 Instagram 文件夹，和当前所在的文件夹无关
	const openUploadMenu = (e: React.MouseEvent<HTMLElement>) =>
		openMenuAt(e.currentTarget, [
			...uploadMenuItems(uploadTarget, uploadTarget ? "folder" : "none"),
			{
				label: t.upload.menuInstagram,
				icon: <IconLink size={18} />,
				onSelect: () => openInstagramImport(qc, (folderId) => void navigate({ to: "/folders/$folderId", params: { folderId } })),
			},
		]);
	// 上传在后台进行，切换页面不受影响；顶栏按钮显示进度
	const uploadPct = useUploadProgress();
	const kaleidoscopeSource = useKaleidoscopeSource();
	const [kaleidoscope, setKaleidoscope] = useState(kaleidoscopeSource);
	const kaleidoscopeKey = kaleidoscopeSource ? JSON.stringify([kaleidoscopeSource.key, kaleidoscopeSource.path]) : "";
	// 切换范围（包括筛选和排序）时关闭旧模式，重新进入时一定读取当前范围。
	useEffect(() => setKaleidoscope(null), [kaleidoscopeKey]);
	// 外壳已经画出来了：撤掉 index.html 的启动画面，之后由各页的骨架屏接手
	useEffect(hideSplash, []);

	return (
		<div className="min-h-dvh">
			<header className="sticky top-0 z-30 flex [view-transition-name:app-header] h-[var(--header-h)] select-none items-center gap-3 border-b border-border bg-bg/90 pl-[max(0.75rem,var(--safe-left))] pr-[max(0.75rem,var(--safe-right))] pt-[var(--safe-top)] backdrop-blur md:pl-[max(1rem,var(--safe-left))] md:pr-[max(1rem,var(--safe-right))]">
				<Link
					to="/"
					className="flex shrink-0 items-center gap-2.5 rounded-lg md:w-[calc(var(--sidebar-w)-var(--safe-left)-1rem)] md:pl-2"
					aria-label={t.nav.home(t.app.name)}
				>
					<IconLogo />
					<span className="text-lg font-bold tracking-wide">{t.app.name}</span>
				</Link>
				{/* 唯一的搜索框（桌面）：输入就跳到探索页显示结果；手机顶栏放不下，搜索框在探索页里 */}
				<SearchBox className="hidden h-11 max-w-2xl flex-1 md:flex" />
				<div className="ml-auto flex items-center gap-1">
					<Link to="/search" className="icon-btn md:hidden" aria-label={t.nav.explore}>
						<IconSearch />
					</Link>
					<Link to="/library" className="icon-btn md:hidden" aria-label={t.nav.library}>
						<IconLibrary />
					</Link>
					{kaleidoscopeSource && (
						<button
							type="button"
							className="btn hidden sm:inline-flex"
							aria-label={t.kaleidoscope.dialog}
							title={t.kaleidoscope.dialog}
							onClick={() => setKaleidoscope(kaleidoscopeSource)}
						>
							<IconKaleidoscope size={18} />
							<span className="sr-only sm:not-sr-only">{t.kaleidoscope.dialog}</span>
						</button>
					)}
					<button type="button" className="btn hidden sm:inline-flex" aria-haspopup="menu" onClick={openUploadMenu}>
						<IconUpload size={18} />
						{t.nav.upload}
						{uploadPct !== null && <span className="tabular-nums text-accent-ink">{uploadPct}%</span>}
					</button>
					<button
						type="button"
						className="icon-btn relative sm:hidden"
						aria-haspopup="menu"
						aria-label={uploadPct !== null ? t.nav.uploadingPct(uploadPct) : t.nav.upload}
						onClick={openUploadMenu}
					>
						<IconUpload />
						{uploadPct !== null && <ProgressRing pct={uploadPct} />}
					</button>
					<Link to="/settings" className="icon-btn" aria-label={t.nav.settings} activeProps={{ className: "bg-surface" }}>
						<IconSettings />
					</Link>
				</div>
			</header>

			{kaleidoscope && <Kaleidoscope source={kaleidoscope} onClose={() => setKaleidoscope(null)} />}
			<PrivacyCurtain />
			<ConnectionBanner />
			<GuardBanner />
			<UploadWatcher />
			<UploadPanel />
			<UploadDoneToast />
			<DropUpload />
			<PasteUpload />
			<UploadPicker />
			<ContextMenuHost />
			<PullToRefresh />

			<nav
				aria-label={t.nav.main}
				className="fixed bottom-0 left-0 top-[var(--header-h)] z-20 hidden [view-transition-name:app-sidebar] w-[var(--sidebar-w)] select-none flex-col gap-0.5 overflow-y-auto overscroll-contain pb-[max(1.5rem,var(--safe-bottom))] pl-[calc(0.5rem+var(--safe-left))] pr-2 pt-3 md:flex"
			>
				<SideLink to="/" icon={<IconHome />} exact>
					{t.gallery.home}
				</SideLink>
				<SideLink to="/people" forceActive={pathname.startsWith("/portraits/")} icon={<IconPeople />}>
					{t.people.title}
				</SideLink>
				<SideLink to="/albums" icon={<IconAlbum />}>
					{t.albums.title}
				</SideLink>
				<FoldersNav />
				<SideLink to="/favorites" icon={<IconHeart />}>
					{t.favorites.title}
				</SideLink>
				<SideLink to="/recent" icon={<IconClock />}>
					{t.recent.title}
				</SideLink>
				<SideLink to="/shuffle" icon={<IconShuffle />}>
					{t.gallery.shuffle}
				</SideLink>
				<SideLink to="/photos" icon={<IconPhotos />}>
					{t.gallery.allPhotos}
				</SideLink>
				<Pins />
				<SideLink to="/archive" icon={<IconArchive />}>
					{t.archive.title}
				</SideLink>
				{/* 整理：重复照片、原图压缩、细节不足都在这一页里，进入其中一个时这一项也算选中 */}
				<SideLink
					to="/organize"
					icon={<IconOrganize />}
					forceActive={["/organize", "/duplicates", "/compress", "/quality"].some((p) => under(pathname, p))}
				>
					{t.organize.title}
				</SideLink>
				{/* 小标题本身就是探索页的入口（搜索结果也在那里） */}
				<Link
					to="/search"
					className="mt-4 flex items-center gap-1 self-start rounded-full px-4 py-1 text-xs font-semibold tracking-wider text-muted transition hover:bg-surface hover:text-fg"
					activeProps={{ className: "!text-accent-ink" }}
					activeOptions={{ includeSearch: false }}
				>
					{t.nav.explore}
					<IconChevronRight size={14} />
				</Link>

				<SideLink to="/smart-sets" icon={<IconSimilar />}>
					{t.topics.title}
				</SideLink>
				<SideLink to="/map" icon={<IconMap />}>
					{t.nav.map}
				</SideLink>
				<SideLink to="/stats" icon={<IconChart />}>
					{t.nav.stats}
				</SideLink>
				<div className="mx-4 my-3 border-t border-border" />
				<SideLink to="/trash" icon={<IconTrash />}>
					{t.trash.title}
				</SideLink>
				<StorageMeter className="mt-auto" />
			</nav>

			<main className="px-2 pb-[calc(var(--tabbar-h)+1.5rem)] pt-3 sm:px-4 md:pb-[max(2.5rem,var(--safe-bottom))] md:pl-[calc(var(--sidebar-w)+0.5rem)] md:pr-[max(1.5rem,var(--safe-right))]">
				<Suspense fallback={null}>
					<Outlet />
				</Suspense>
			</main>

			<nav
				aria-label={t.nav.tabbar}
				className="fixed inset-x-0 bottom-0 z-30 flex h-[var(--tabbar-h)] [view-transition-name:app-tabbar] select-none items-stretch border-t border-border bg-card/95 pb-[var(--safe-bottom)] pl-[max(0.25rem,var(--safe-left))] pr-[max(0.25rem,var(--safe-right))] backdrop-blur md:hidden"
			>
				<Tab to="/" icon={<IconHome />} exact>
					{t.gallery.home}
				</Tab>
				<Tab to="/people" icon={<IconPeople />} forceActive={pathname.startsWith("/portraits/")}>
					{t.people.title}
				</Tab>
				<Tab to="/shuffle" icon={<IconShuffle />}>
					{t.gallery.random}
				</Tab>
				<Tab to="/folders/$folderId" params={{ folderId: "root" }} icon={<IconFolder />} forceActive={pathname.startsWith("/folders/")}>
					{t.folders.title}
				</Tab>
				<Tab to="/favorites" icon={<IconHeart />}>
					{t.favorites.title}
				</Tab>
			</nav>
		</div>
	);
}

const sideClass = "flex min-h-11 items-center gap-3.5 rounded-full px-4 text-sm font-medium text-fg/80 transition hover:bg-surface hover:text-fg";
const sideActive = { className: "!bg-accent-soft !text-accent-ink font-semibold" };

function SideLink({
	to,
	icon,
	exact,
	forceActive,
	children,
}: {
	to:
		| "/"
		| "/photos"
		| "/people"
		| "/shuffle"
		| "/favorites"
		| "/map"
		| "/stats"
		| "/smart-sets"
		| "/albums"
		| "/recent"
		| "/archive"
		| "/organize"
		| "/trash";
	icon: React.ReactNode;
	exact?: boolean;
	forceActive?: boolean;
	children: React.ReactNode;
}) {
	return (
		<Link
			to={to}
			className={`${sideClass} ${forceActive ? sideActive.className : ""}`}
			activeProps={sideActive}
			activeOptions={{ exact: !!exact, includeSearch: false }}
		>
			{icon}
			{children}
		</Link>
	);
}

function Tab({
	to,
	params,
	icon,
	exact,
	forceActive,
	children,
}: {
	to: "/" | "/photos" | "/people" | "/shuffle" | "/favorites" | "/albums" | "/search" | "/folders/$folderId" | "/library";
	params?: { folderId: string };
	icon: React.ReactNode;
	exact?: boolean;
	forceActive?: boolean;
	children: React.ReactNode;
}) {
	return (
		<Link
			to={to}
			params={params as never}
			activeOptions={{ exact: !!exact, includeSearch: false }}
			// 和系统相册一样：已经在这个标签的首页时再点一次，回到顶部（时间线很长时不用一路滑回去）。
			// 离得远就直接跳过去：平滑滚动会途经几万张照片，快速滚动的检测（library/scrub.ts）也会让中间的月份不加载。
			onClick={(e) => {
				if (!e.currentTarget.hasAttribute("data-status") || window.scrollY <= 0) return;
				e.preventDefault();
				window.scrollTo({ top: 0, behavior: window.scrollY > window.innerHeight * 3 ? "instant" : "smooth" });
			}}
			className="flex flex-1 flex-col items-center justify-center gap-1 text-fg/75"
		>
			{({ isActive }: { isActive: boolean }) => {
				const on = isActive || forceActive;
				return (
					<>
						<span
							className={`flex h-8 w-full max-w-16 items-center justify-center rounded-full transition ${on ? "tab-pill-in bg-accent-soft text-accent-ink" : ""}`}
						>
							{icon}
						</span>
						<span className={`text-xs ${on ? "font-bold text-fg" : "font-medium"}`}>{children}</span>
					</>
				);
			}}
		</Link>
	);
}

// 地图库约 1 MB，只在打开地图页时加载
const MapPage = lazy(() => import("./routes/MapPage").then((m) => ({ default: m.MapPage })));
const LazyMap = () => (
	<Suspense fallback={<p className="text-muted">{t.nav.loadingMap}</p>}>
		<MapPage />
	</Suspense>
);

const viewerSearch = (s: Record<string, unknown>): { a?: string } => ({
	a: typeof s.a === "string" && /^[0-9A-Z]{26}$/.test(s.a) ? s.a : undefined,
});

const rootRoute = createRootRoute({ component: Layout });

// 设置：外壳 + 分页（宽屏时左侧有分页导航）
const settingsRoute = createRoute({ getParentRoute: () => rootRoute, path: "/settings", component: SettingsLayout });
const settingsTree = settingsRoute.addChildren([
	createRoute({ getParentRoute: () => settingsRoute, path: "/", component: SettingsOverview }),
	createRoute({ getParentRoute: () => settingsRoute, path: "/processing", component: ProcessingPage }),
	createRoute({ getParentRoute: () => settingsRoute, path: "/guard", component: GuardPage }),
	createRoute({ getParentRoute: () => settingsRoute, path: "/stacks", component: StacksPage }),
]);
const routeTree = rootRoute.addChildren([
	createRoute({
		getParentRoute: () => rootRoute,
		path: "/",
		component: Gallery,
		validateSearch: validateTimelineSearch,
		beforeLoad: ({ search }) => {
			if (search.a || search.m) throw redirect({ to: "/photos", search, replace: true });
		},
	}),
	createRoute({
		getParentRoute: () => rootRoute,
		path: "/shuffle",
		component: Shuffle,
		validateSearch: (s: Record<string, unknown>): { a?: string; seed?: number; mode?: string } => ({
			...viewerSearch(s),
			seed: typeof s.seed === "number" ? s.seed : undefined,
			mode: typeof s.mode === "string" ? s.mode : undefined,
		}),
	}),
	createRoute({
		getParentRoute: () => rootRoute,
		path: "/batch",
		component: BatchPage,
		validateSearch: (s: Record<string, unknown>): { a?: string; folder?: string; since?: number; until?: number } => ({
			...viewerSearch(s),
			folder: typeof s.folder === "string" ? s.folder : "",
			since: Number(s.since),
			until: Number(s.until),
		}),
	}),
	createRoute({ getParentRoute: () => rootRoute, path: "/portraits/$id", component: PortraitPage, validateSearch: viewerSearch }),
	createRoute({ getParentRoute: () => rootRoute, path: "/photos", component: TimelinePage, validateSearch: validateTimelineSearch }),
	createRoute({ getParentRoute: () => rootRoute, path: "/library", component: LibraryHome }),
	createRoute({ getParentRoute: () => rootRoute, path: "/folders/$folderId", component: FoldersPage, validateSearch: folderSearch }),
	createRoute({ getParentRoute: () => rootRoute, path: "/albums", component: AlbumsPage }),
	createRoute({ getParentRoute: () => rootRoute, path: "/albums/$albumId", component: AlbumPage, validateSearch: listSearch }),
	createRoute({ getParentRoute: () => rootRoute, path: "/map", component: LazyMap, validateSearch: viewerSearch }),
	createRoute({ getParentRoute: () => rootRoute, path: "/stats", component: StatsPage }),
	createRoute({ getParentRoute: () => rootRoute, path: "/bursts/$assetId", component: BurstPage, validateSearch: viewerSearch }),
	createRoute({ getParentRoute: () => rootRoute, path: "/favorites", component: FavoritesPage, validateSearch: viewerSearch }),
	createRoute({ getParentRoute: () => rootRoute, path: "/recent", component: RecentPage, validateSearch: viewerSearch }),
	createRoute({ getParentRoute: () => rootRoute, path: "/people", component: PeoplePage }),
	createRoute({ getParentRoute: () => rootRoute, path: "/people/$personId", component: PersonPage, validateSearch: listSearch }),
	createRoute({ getParentRoute: () => rootRoute, path: "/smart-sets", component: SmartSetsPage }),
	createRoute({ getParentRoute: () => rootRoute, path: "/smart-sets/$setId", component: SmartSetPage, validateSearch: validateSmartSetSearch }),
	createRoute({ getParentRoute: () => rootRoute, path: "/duplicates", component: DuplicatesPage, validateSearch: viewerSearch }),
	createRoute({ getParentRoute: () => rootRoute, path: "/live/$assetId", component: LivePhotoPage }),
	createRoute({ getParentRoute: () => rootRoute, path: "/organize", component: OrganizePage }),
	createRoute({ getParentRoute: () => rootRoute, path: "/compress", component: CompressPage, validateSearch: viewerSearch }),
	createRoute({ getParentRoute: () => rootRoute, path: "/quality", component: QualityPage, validateSearch: viewerSearch }),
	createRoute({ getParentRoute: () => rootRoute, path: "/archive", component: ArchivePage, validateSearch: listSearch }),
	createRoute({ getParentRoute: () => rootRoute, path: "/trash", component: TrashPage, validateSearch: viewerSearch }),
	createRoute({ getParentRoute: () => rootRoute, path: "/search", component: SearchPage, validateSearch: exploreSearch }),
	settingsTree,
]);

export const router = createRouter({ routeTree, defaultViewTransition: pageTransition });

declare module "@tanstack/react-router" {
	interface Register {
		router: typeof router;
	}
}
