import { useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef } from "react";
import { useUploadTarget } from "./DropUpload";
import { clipboardImages } from "./clipboard";
import { uploadTo } from "./picker";

/** 浏览器“复制图片”的全局兜底：粘贴后进入现有本地上传队列，目标规则与拖放相同。 */
export function PasteUpload() {
	const target = useUploadTarget();
	const targetRef = useRef(target);
	targetRef.current = target;
	const qc = useQueryClient();

	useEffect(() => {
		const onPaste = (event: ClipboardEvent) => {
			const files = clipboardImages(event.clipboardData);
			if (!files.length) return;
			event.preventDefault();
			void uploadTo(qc, targetRef.current, files, { keepStructure: false });
		};
		window.addEventListener("paste", onPaste);
		return () => window.removeEventListener("paste", onPaste);
	}, [qc]);

	return null;
}
