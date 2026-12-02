import { useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { errorText } from "../api";
import { t } from "../i18n";
import { alertDialog } from "../ui/confirm";
import { IconLink } from "../ui/icons";
import { downloadImage, parseImageUrl } from "./clipboard";
import { uploadTo } from "./picker";

/** 文件夹页：读取剪贴板里的图片地址，下载成 File 后复用普通上传队列。 */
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
				const file = await downloadImage(url);
				await uploadTo(qc, folderId, [file], { keepStructure: false });
			} catch (e) {
				await alertDialog(t.upload.clipboardAdd, errorText(e));
			}
		} finally {
			setBusy(false);
		}
	};

	const label = busy ? t.upload.clipboardDownloading : t.upload.clipboardAdd;
	return (
		<button type="button" className="btn max-sm:h-11 max-sm:w-11 max-sm:px-0" aria-label={label} title={t.upload.clipboardAdd} aria-busy={busy} disabled={busy} onClick={() => void add()}>
			<IconLink size={18} />
			<span className="sr-only sm:not-sr-only">{label}</span>
		</button>
	);
}
