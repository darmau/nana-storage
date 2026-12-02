import { useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { api, errorText } from "../api";
import { t } from "../i18n";
import { invalidateLibrary } from "../library/actions";
import { armLibrarySync } from "../library/sync";
import { alertDialog } from "../ui/confirm";
import { IconLink } from "../ui/icons";
import { parseImageUrl } from "./clipboard";

/** 文件夹页：把剪贴板里的图片地址交给 Worker 下载、入库和创建处理任务。 */
export function ClipboardImageButton({ folderId }: { folderId: string | null }) {
	const qc = useQueryClient();
	const [busy, setBusy] = useState(false);

	const add = async () => {
		if (busy) return;
		setBusy(true);
		try {
			let text: string;
			try {
				text = await navigator.clipboard.readText();
			} catch {
				await alertDialog(t.upload.clipboardAdd, t.upload.clipboardReadFailed);
				return;
			}
			const url = parseImageUrl(text);
			if (!url) {
				await alertDialog(t.upload.clipboardAdd, t.upload.clipboardInvalid);
				return;
			}
			try {
				const result = await api<{ status: "imported" | "duplicate" }>("/imports/image", {
					method: "POST",
					json: { url: url.href, folderId, tzOffsetMin: -new Date().getTimezoneOffset() },
				});
				invalidateLibrary(qc);
				armLibrarySync();
				if (result.status === "duplicate") await alertDialog(t.upload.clipboardAdd, t.upload.clipboardDuplicate);
			} catch (e) {
				await alertDialog(t.upload.clipboardAdd, errorText(e));
			}
		} finally {
			setBusy(false);
		}
	};

	const label = busy ? t.upload.clipboardImporting : t.upload.clipboardAdd;
	return (
		<button type="button" className="btn max-sm:h-11 max-sm:w-11 max-sm:px-0" aria-label={label} title={t.upload.clipboardAdd} aria-busy={busy} disabled={busy} onClick={() => void add()}>
			<IconLink size={18} />
			<span className="sr-only sm:not-sr-only">{label}</span>
		</button>
	);
}
