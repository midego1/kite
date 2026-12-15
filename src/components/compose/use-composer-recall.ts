"use client";

import { useEffect, useRef, type RefObject } from "react";
import toast from "react-hot-toast";
import { t } from "@/lib/i18n/translator";

/**
 * "New message" while the floating composer is already open (`recall` rises): the composer comes forward and takes the
 * focus, and says why nothing new opened when it holds a message.
 */
export function useComposerRecall({
	recall,
	mode,
	formRef,
	hasContent,
	setMinimized,
}: {
	recall: number;
	mode: "page" | "popup" | "inline";
	formRef: RefObject<HTMLFormElement | null>;
	hasContent: boolean;
	setMinimized: (minimized: boolean) => void;
}) {
	const seen = useRef(recall);
	useEffect(() => {
		if (recall === seen.current || mode !== "popup") return;
		seen.current = recall;
		// eslint-disable-next-line react-hooks/set-state-in-effect
		setMinimized(false);
		// After the restored fields are shown again, so they can take the focus.
		requestAnimationFrame(() => {
			const form = formRef.current;
			const recipients = form?.querySelector<HTMLInputElement>('[id$="-to"]');
			if (recipients && !hasContent) recipients.focus();
			else form?.querySelector<HTMLElement>("[contenteditable='true']")?.focus();
		});
		if (hasContent) toast(t("Close this message to start another. It is kept in Drafts."), { id: "compose-recall" });
	}, [formRef, hasContent, mode, recall, setMinimized]);
}
