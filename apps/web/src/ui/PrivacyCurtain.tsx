import { useEffect, useRef } from "react";
import { t } from "../i18n";

const KEY = "nana:curtain";
export function curtainEnabled() {
	try {
		return localStorage.getItem(KEY) === "1";
	} catch {
		return false;
	}
}

export function CurtainSetting() {
	return (
		<label className="flex items-center gap-3 px-4 py-3 text-sm">
			<input
				type="checkbox"
				defaultChecked={curtainEnabled()}
				onChange={(e) => {
					try {
						localStorage.setItem(KEY, e.target.checked ? "1" : "0");
					} catch {
						e.target.checked = curtainEnabled();
					}
				}}
			/>
			{t.gallery.curtain}
		</label>
	);
}

// This is a visual cover only. Access continues to handle authentication.
export function PrivacyCurtain() {
	const ref = useRef<HTMLDialogElement>(null);
	useEffect(() => {
		const cover = () => {
			const dialog = ref.current;
			if (dialog && !dialog.open && curtainEnabled()) dialog.showModal();
		};
		cover();
		const onChange = () => {
			if (document.hidden) cover();
		};
		document.addEventListener("visibilitychange", onChange);
		return () => document.removeEventListener("visibilitychange", onChange);
	}, []);
	return (
		<dialog ref={ref} onCancel={(e) => e.preventDefault()} className="m-auto rounded-3xl bg-bg p-8 text-fg backdrop:bg-bg">
			<button className="btn-primary" onClick={() => ref.current?.close()}>
				{t.gallery.reveal}
			</button>
		</dialog>
	);
}
