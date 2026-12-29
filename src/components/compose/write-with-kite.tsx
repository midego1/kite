"use client";

import { lazy, Suspense, useEffect, useState } from "react";
import { Sparkles } from "lucide-react";
import { Tooltip } from "@/components/ui/tooltip";
import { authFetch } from "@/lib/auth/client";
import type { WriteWithKiteComposer, WriteWithKiteSelection } from "./write-with-kite-types";
import { MAILBOXES_CHANGED_EVENT } from "@/components/mailbox-provider-utils";
import { useT } from "@/lib/i18n/use-t";
import { useGlass } from "@/components/glass/use-glass-inbox";
import { ComposeToolButton } from "./compose-tool-button";
import { restorePictureReferences } from "./composer-picture-utils";

// The panel, its requests and HTML handling load only when the button is used.
const WriteWithKitePanel = lazy(() => import("./write-with-kite-panel"));

/** The editor's current selection, clipped to the text before the signature; null when there is none. */
function editorSelection(editor: HTMLElement): WriteWithKiteSelection | null {
	const selection = window.getSelection();
	if (!selection || selection.rangeCount === 0 || selection.isCollapsed) return null;
	const range = selection.getRangeAt(0).cloneRange();
	if (!editor.contains(range.commonAncestorContainer)) return null;
	const signature = editor.querySelector("[data-kite-signature], [data-mailflare-signature]");
	if (signature) {
		if (signature.contains(range.startContainer)) return null;
		if (range.comparePoint(signature, 0) <= 0) range.setEndBefore(signature);
	}
	const text = range.toString();
	if (!text.trim()) return null;
	// A template loads nothing, and the pictures go back to being named by Content-ID.
	const holder = document.createElement("template");
	holder.content.appendChild(range.cloneContents());
	restorePictureReferences(holder.content, null);
	return { range, text, html: holder.innerHTML };
}

/** ⌘J on Apple devices, Ctrl+J elsewhere; both open the panel on any platform. */
function shortcutLabel(): string {
	const platform = typeof navigator === "undefined" ? "" : navigator.platform || navigator.userAgent;
	return /Mac|iPhone|iPad/i.test(platform) ? "⌘J" : "Ctrl+J";
}

/**
 * The composer's Write with Kite button. It shows only when the assistant may write for this mailbox (assistant on,
 * a provider configured, AI on for the mailbox, an external provider allowed by the primary admin, and send access),
 * and opens with ⌘J.
 */
export function WriteWithKite({
	editorId,
	mailboxId,
	composer,
	disabled,
}: {
	editorId: string;
	/** The mailbox the composer sends from, which the sidebar's choice does not decide. */
	mailboxId: string | undefined;
	composer: WriteWithKiteComposer;
	/** The draft is not loaded, so the fields take nothing. */
	disabled: boolean;
}) {
	const t = useT();
	const glass = useGlass();
	// The composer's own mailbox (its From), not the sidebar's. The answer is kept per mailbox, so changing From hides
	// the button until that mailbox's answer arrives.
	const [checked, setChecked] = useState<{ mailboxId: string; available: boolean } | null>(null);
	const [openState, setOpen] = useState<{ mailboxId: string; selection: WriteWithKiteSelection | null } | null>(null);
	// A panel belongs to the mailbox it was opened for: changing From closes it, and it does not come back with the answer.
	const open = !disabled && openState?.mailboxId === mailboxId ? openState : null;
	const available = !!mailboxId && checked?.mailboxId === mailboxId && checked.available;

	// Checked again when the mailbox list changes, which is how "No AI for this mailbox" announces itself.
	const [listVersion, setListVersion] = useState(0);
	useEffect(() => {
		const bump = () => setListVersion((value) => value + 1);
		window.addEventListener(MAILBOXES_CHANGED_EVENT, bump);
		return () => window.removeEventListener(MAILBOXES_CHANGED_EVENT, bump);
	}, []);

	useEffect(() => {
		let active = true;
		if (!mailboxId) return;
		void authFetch(`/api/agent/compose?mailboxId=${encodeURIComponent(mailboxId)}`, { redirectOnUnauthorized: false })
			.then(async (response) => {
				const data = (await response.json().catch(() => ({}))) as { available?: boolean };
				if (active) setChecked({ mailboxId, available: response.ok && data.available === true });
			})
			.catch(() => undefined);
		return () => {
			active = false;
		};
	}, [mailboxId, listVersion]);

	function openPanel() {
		const editor = document.getElementById(editorId);
		if (editor && mailboxId) setOpen({ mailboxId, selection: editorSelection(editor) });
	}

	useEffect(() => {
		const editor = document.getElementById(editorId);
		if (!available || disabled || !editor) return;
		const onKeyDown = (event: KeyboardEvent) => {
			if (!(event.metaKey || event.ctrlKey) || event.key.toLowerCase() !== "j") return;
			event.preventDefault();
			if (mailboxId) setOpen({ mailboxId, selection: editorSelection(editor) });
		};
		editor.addEventListener("keydown", onKeyDown);
		return () => editor.removeEventListener("keydown", onKeyDown);
	}, [available, disabled, editorId, mailboxId]);

	if (!available) return null;
	return (
		<>
			<Tooltip label={t("Write with Kite ({shortcutLabel})", { shortcutLabel: shortcutLabel() })}>
				<ComposeToolButton
					glass={glass}
					data-compose-kite=""
					label={t("Write with Kite")}
					aria-expanded={!!open}
					disabled={disabled}
					onMouseDown={(event) => event.preventDefault()}
					onClick={() => (open ? setOpen(null) : openPanel())}
					classicClassName="text-blue-600 hover:bg-blue-50 hover:text-blue-700"
				>
					<Sparkles className="h-4 w-4" />
				</ComposeToolButton>
			</Tooltip>
			{open && (
				<Suspense fallback={null}>
					<WriteWithKitePanel
						editorId={editorId}
						mailboxId={mailboxId}
						composer={composer}
						selection={open.selection}
						onClose={() => {
							setOpen(null);
							// Focus goes back to where the user was writing.
							document.getElementById(editorId)?.focus();
						}}
					/>
				</Suspense>
			)}
		</>
	);
}
