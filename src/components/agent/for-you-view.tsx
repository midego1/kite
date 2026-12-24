"use client";

import Link from "next/link";
import { useLayoutEffect, useRef, useState } from "react";
import { Sparkles } from "lucide-react";
import { Button } from "@/components/ui/button";
import { EmptyState, PanelHeader } from "@/components/ui/page";
import { Checkbox } from "@/components/ui/checkbox";
import { SuggestionPreviewRow } from "./suggestion-preview";
import { previewHintId } from "./suggestion-preview-utils";
import { formatMessageListTimestamp } from "@/components/messages/utils";
import { dispatchAgentSuggestionChanged } from "@/hooks/message-realtime-utils";
import type { OpenSuggestion } from "@/hooks/open-suggestions-types";
import { useOpenSuggestions } from "@/hooks/use-open-suggestions";
import { authFetch } from "@/lib/auth/client";
import { isSameOriginPath } from "@/lib/modules/path-utils";
import { FOR_YOU_KIND_LABELS, groupForYou, keepListedSelection } from "@/lib/agent/auto-read/for-you-utils";
import { CARD_CLASS, TABLE_HEAD_CLASS } from "@/components/ui/page-utils";

async function dismissAll(ids: string[]): Promise<number> {
	let failed = 0;
	for (const id of ids) {
		const response = await authFetch(`/api/agent/suggestions/${encodeURIComponent(id)}/dismiss`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: "{}",
		}).catch(() => null);
		if (!response?.ok) failed += 1;
	}
	return failed;
}

const rowsIn = (root: HTMLElement | null) =>
	Array.from(root?.querySelectorAll<HTMLElement>("[data-for-you-entry]") ?? []);

/** A row's message link, or its checkbox when it has none. */
function focusRow(row: HTMLElement, options?: FocusOptions) {
	(row.querySelector<HTMLElement>("a[href]") ?? row.querySelector<HTMLElement>("button, input"))?.focus(options);
}

/**
 * A row that leaves the list with the focus in it hands it to the row after it, else the one before it, else to what
 * the empty page says. A row that Undo brings back takes a focus nothing else has.
 */
function useFocusAfterLeaving() {
	const root = useRef<HTMLDivElement>(null);
	const empty = useRef<HTMLDivElement>(null);
	/** The rows to try, nearest first, from the moment the focused one is taken out until the list is drawn again. */
	const next = useRef<HTMLElement[] | null>(null);
	const left = useRef<string | null>(null);
	useLayoutEffect(() => {
		// The notice whose Undo was pressed takes the focus with it when it goes, a moment later.
		if (left.current && document.activeElement?.matches("body, .kite-toast *")) {
			const back = rowsIn(root.current).find((row) => row.dataset.forYouEntry === left.current);
			if (back) {
				left.current = null;
				focusRow(back);
			}
		}
		if (!next.current) return;
		const row = next.current.find((candidate) => candidate.isConnected);
		next.current = null;
		if (row) focusRow(row);
		else empty.current?.focus();
	});
	function leaving(id: string) {
		const rows = rowsIn(root.current);
		const index = rows.findIndex((row) => row.dataset.forYouEntry === id);
		if (!rows[index]?.contains(document.activeElement)) return;
		left.current = id;
		next.current = [...rows.slice(index + 1), ...rows.slice(0, index).reverse()];
	}
	return { root, empty, leaving };
}

function ForYouEntry({
	suggestion,
	mailbox,
	selected,
	onToggle,
	onLeave,
}: {
	suggestion: OpenSuggestion;
	mailbox: string | null;
	selected: boolean;
	onToggle: (id: string) => void;
	/** Called while the row is still in the page. */
	onLeave: (id: string) => void;
}) {
	const leave = useRef(onLeave);
	useLayoutEffect(() => {
		leave.current = onLeave;
	});
	useLayoutEffect(() => () => leave.current(suggestion.id), [suggestion.id]);
	const subject = suggestion.message.subject || "(No subject)";
	const summary = (
		<>
			<span dir="auto" className="block truncate text-sm font-medium text-neutral-900">
				{subject}
			</span>
			<span dir="auto" className="block truncate text-sm text-neutral-600">
				{suggestion.title}
			</span>
			<span dir="auto" className="block truncate text-xs text-neutral-500">
				{[suggestion.message.from, mailbox].filter(Boolean).join(" · ")}
			</span>
		</>
	);
	return (
		<SuggestionPreviewRow
			suggestion={suggestion}
			mailbox={mailbox}
			className="flex items-start gap-3 px-4 py-3"
			data-for-you-entry={suggestion.id}
		>
			<Checkbox
				className="mt-1"
				checked={selected}
				onChange={() => onToggle(suggestion.id)}
				aria-label={`Select ${subject}`}
			/>
			{isSameOriginPath(suggestion.messageTarget.href) ? (
				<Link
					href={suggestion.messageTarget.href}
					aria-describedby={previewHintId(suggestion.id)}
					className="min-w-0 flex-1 rounded-md hover:text-blue-700 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-600"
				>
					{summary}
				</Link>
			) : (
				<div className="min-w-0 flex-1">{summary}</div>
			)}
			<time dateTime={suggestion.createdAt} className="shrink-0 text-xs text-neutral-500">
				{formatMessageListTimestamp(suggestion.createdAt)}
			</time>
		</SuggestionPreviewRow>
	);
}

/** Open Kite suggestions from every full-access mailbox, grouped by kind, with bulk Dismiss. */
export function ForYouView() {
	const { loaded, suggestions, total, kindTotals, mailboxes, reload } = useOpenSuggestions();
	const [selected, setSelected] = useState<Set<string>>(new Set());
	const [dismissing, setDismissing] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const listed = keepListedSelection(selected, suggestions);
	const groups = groupForYou(suggestions);
	const addresses = new Map(mailboxes.map((mailbox) => [mailbox.id, mailbox.address]));
	const showMailbox = mailboxes.length > 1;
	const { root, empty, leaving } = useFocusAfterLeaving();

	function toggle(id: string) {
		const next = new Set(listed);
		if (next.has(id)) next.delete(id);
		else next.add(id);
		setSelected(next);
	}

	async function dismissSelected(button: HTMLElement) {
		const ids = [...listed];
		// The button is about to be disabled, which would drop the focus: it goes to the first row that stays, and
		// only the keyboard scrolls there.
		const rows = rowsIn(root.current);
		const row = rows.find(({ dataset }) => !listed.has(dataset.forYouEntry!)) ?? rows[0];
		if (row) focusRow(row, { preventScroll: !button.matches(":focus-visible") });
		setDismissing(true);
		setError(null);
		const failed = await dismissAll(ids);
		setDismissing(false);
		setSelected(new Set());
		if (failed > 0) setError(`${failed} of ${ids.length} suggestions could not be dismissed.`);
		reload();
		dispatchAgentSuggestionChanged();
		window.dispatchEvent(new Event("kite:messages-changed"));
	}

	return (
		<div ref={root} className="flex min-h-full flex-col">
			<PanelHeader
				icon={Sparkles}
				title="For you"
				actions={
					suggestions.length > 0 && (
						<>
							<label className="flex items-center gap-2 text-sm text-neutral-700">
								<Checkbox
									checked={listed.size === suggestions.length}
									onChange={(event) =>
										setSelected(event.target.checked ? new Set(suggestions.map((item) => item.id)) : new Set())
									}
								/>
								Select all
							</label>
							<Button
								variant="outline"
								size="sm"
								disabled={listed.size === 0 || dismissing}
								onClick={(event) => void dismissSelected(event.currentTarget)}
							>
								{dismissing ? "Dismissing..." : listed.size > 0 ? `Dismiss (${listed.size})` : "Dismiss"}
							</Button>
						</>
					)
				}
			/>
			<div className="mx-auto w-full max-w-3xl p-6 max-md:p-4">
				<p className="text-sm text-neutral-500">What Kite noticed in your mail. Nothing happens until you act.</p>
				{error && (
					<p role="alert" className="mt-4 text-sm text-red-600">
						{error}
					</p>
				)}
				{!loaded && <p className="mt-6 text-sm text-neutral-500">Loading…</p>}
				{total > suggestions.length && (
					<p data-for-you-truncated className="mt-4 text-sm text-neutral-600">
						Showing the newest {suggestions.length} of {total} suggestions.
					</p>
				)}
				{loaded && suggestions.length === 0 && (
					<div ref={empty} tabIndex={-1} className="focus:outline-none">
						<EmptyState icon={Sparkles} title="Nothing needs your attention right now." className="mt-6" />
					</div>
				)}
				{groups.map((group) => (
					<section
						key={group.kind}
						aria-labelledby={`for-you-${group.kind}`}
						className={`mt-6 overflow-hidden ${CARD_CLASS}`}
					>
						<h2 id={`for-you-${group.kind}`} className={`${TABLE_HEAD_CLASS} px-4 py-2`}>
							{FOR_YOU_KIND_LABELS[group.kind] ?? group.kind}{" "}
							<span className="font-normal text-neutral-500">({kindTotals[group.kind] ?? group.items.length})</span>
						</h2>
						<ul className="divide-y divide-neutral-200">
							{group.items.map((suggestion) => (
								<ForYouEntry
									key={suggestion.id}
									suggestion={suggestion}
									mailbox={showMailbox ? (addresses.get(suggestion.mailboxId) ?? null) : null}
									selected={listed.has(suggestion.id)}
									onToggle={toggle}
									onLeave={leaving}
								/>
							))}
						</ul>
					</section>
				))}
			</div>
		</div>
	);
}
