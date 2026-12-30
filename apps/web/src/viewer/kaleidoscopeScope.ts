import type { AssetType } from "@nana/shared";
import { useRouterState } from "@tanstack/react-router";
import { useMemo } from "react";
import { listPath, withType } from "../library/TypeFilter";
import type { ListSource } from "../library/queries";
import { useFolderSort, useFolderView } from "../ui/folderView";

interface ScopeSearch {
	type?: AssetType;
	archived?: 1;
	person?: string;
}

/**
 * 顶栏万花筒只支持有明确照片范围的页面。直接复用列表的 path / query key，
 * 类型、归档、人物筛选以及文件夹的当前排序都会原样带进去。
 */
export function useKaleidoscopeSource(): ListSource | null {
	const pathname = useRouterState({ select: (s) => s.location.pathname });
	const search = useRouterState({ select: (s) => s.location.search as ScopeSearch });
	const view = useFolderView();
	const sort = useFolderSort();

	return useMemo(() => {
		if (pathname === "/photos") return { key: ["kaleidoscope", "all"], path: "/kaleidoscope/assets" };

		const folder = /^\/folders\/([^/]+)$/.exec(pathname)?.[1];
		if (folder) {
			const base = search.person ? `/folders/${folder}/people/${search.person}/assets` : `/folders/${folder}/assets`;
			const key = ["folder", folder, search.type, search.person, search.archived === 1, sort.key, sort.asc] as const;
			return {
				key: view === "list" ? [...key, "list"] : key,
				path: listPath(base, {
					type: search.type,
					archived: search.archived === 1,
					view: view === "list" ? "list" : undefined,
					sort,
				}),
			};
		}

		const album = /^\/albums\/([^/]+)$/.exec(pathname)?.[1];
		if (album) {
			return {
				key: ["album", album, search.type, search.archived === 1],
				path: listPath(`/albums/${album}/assets`, { type: search.type, archived: search.archived === 1 }),
			};
		}

		const person = /^\/people\/([^/]+)$/.exec(pathname)?.[1];
		if (person) return { key: ["person", person, search.type], path: withType(`/people/${person}/assets`, search.type) };
		return null;
	}, [pathname, search, sort, view]);
}
