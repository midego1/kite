"use client";

import { useCallback, useEffect, useMemo, useRef, type RefObject } from "react";
import { GlassSheet } from "@/components/glass/glass-sheet";
import { GlassToolbar } from "@/components/glass/kit/glass-toolbar";
import { logicalArrowKey } from "@/components/interface-direction-utils";
import { useMailSearch } from "@/components/mail-search/mail-search-context";
import { MailSearchInput } from "@/components/mail-search/mail-search-input";
import { useSemanticSearchChip } from "@/components/mail-search/use-semantic-search-chip";
import { useSelectedMailbox } from "@/components/mailbox-provider";
import type { Message } from "@/hooks/types";
import { useMessageCounts } from "@/hooks/use-message-counts";
import { usePageLoading } from "@/components/page-loading";
import { useT } from "@/lib/i18n/use-t";
import { mailboxFolderCount } from "@/lib/mailboxes/mailbox-counts-utils";
import { FolderHeading } from "./folder-heading";
import { countsLine } from "./glass-list-header-utils";
import { DrawerMenu } from "./glass-list-header";
import { ListActionsMenu } from "./list-actions-menu";
import { GlassViewSwitch } from "./glass-view-switch";
import { reportListActionError, reportReadOnlySkipped } from "./list-action-toast";
import { MailboxLane } from "./mailbox-lane";
import { adjacentLaneIndex, laneRowFor } from "./mailbox-lanes-utils";
import { LANE_KEYS } from "./message-list-keyboard-utils";
import { DrawerComposeButton } from "./message-list-header";
import type { RowMessageIdsLookup } from "./open-row-context";
import type { MessageFolderConfig } from "./types";
import { useConversationView } from "./use-conversation-view";
import { useMessageAccess } from "./use-message-access";
import { useMessageListKeyboard } from "./use-message-list-keyboard";
import { useLanesShowAllMailboxes, useSideBySide } from "./use-side-by-side";
import { withoutChipTerms } from "./message-list-chips-utils";
import { folderTitle, runBulkMessageAction } from "./utils";

const noop = () => undefined;

type MailboxLanesProps = {
	config: MessageFolderConfig;
	selectedMessageId: string | undefined;
	/** A message is open beside the lanes, which supplies the page's h1. */
	nested: boolean;
	/** A message has taken the lanes' place (below 1200px, or the reader widened over them). */
	hidden: boolean;
	registerRowLookup: (lookup: RowMessageIdsLookup | null) => void;
};

function lanesOf(container: HTMLElement | null): HTMLElement[] {
	return container ? Array.from(container.querySelectorAll<HTMLElement>("[data-lane-list]")) : [];
}

function rowsOf(lane: HTMLElement | undefined): HTMLElement[] {
	return lane ? Array.from(lane.querySelectorAll<HTMLElement>("[data-message-row]")) : [];
}

/** A lane still loading (or not yet scrolled into view, `aria-busy` on its section) has no known row count. */
function rowCountOf(lane: HTMLElement): number | null {
	const rows = rowsOf(lane).length;
	return rows === 0 && lane.closest("[data-lane]")?.getAttribute("aria-busy") === "true" ? null : rows;
}

function focusRow(row: HTMLElement | undefined) {
	const link = row?.querySelector<HTMLElement>("a[href]");
	link?.focus();
	link?.scrollIntoView({ block: "nearest", inline: "nearest" });
}

/**
 * Brings a lane that has not loaded into view, which makes it load, and moves the focus to its row once one arrives,
 * unless the focus has gone somewhere else meanwhile or the lane turns out empty.
 */
function revealLane(lane: HTMLElement, position: number, from: HTMLElement): () => void {
	lane.closest<HTMLElement>("[data-lane]")?.scrollIntoView({ block: "nearest", inline: "nearest" });
	const settle = () => {
		const rows = rowsOf(lane);
		if (rows.length === 0) return false;
		if (from.contains(document.activeElement)) focusRow(rows[laneRowFor(position, rows.length)]);
		return true;
	};
	const observer = new MutationObserver(() => {
		if (settle()) stop();
	});
	const timer = window.setTimeout(() => stop(), 10_000);
	function stop() {
		observer.disconnect();
		window.clearTimeout(timer);
	}
	observer.observe(lane, { childList: true });
	return stop;
}

/**
 * Left and Right from a row go to the lane before or after it, mirrored with the interface (`LANE_KEYS`): to the row
 * at the same position there, else its last. They win over the row's own Left and Right between its controls, which
 * the lanes leave to the mouse and to s (star). A lane that has not loaded yet is brought into view and takes the focus
 * once its rows arrive.
 */
function useLaneArrows(lanesRef: RefObject<HTMLElement | null>) {
	useEffect(() => {
		const container = lanesRef.current;
		if (!container) return;
		const [previous, next] = LANE_KEYS.map((key) => key.key);
		let stopRevealing: () => void = noop;
		const onKeyDown = (event: KeyboardEvent) => {
			if (event.defaultPrevented || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
			const key = logicalArrowKey(event.key);
			if (key !== previous && key !== next) return;
			const row = (event.target as HTMLElement | null)?.closest?.<HTMLElement>("[data-message-row]");
			const lane = row?.closest<HTMLElement>("[data-lane-list]");
			if (!row || !lane) return;
			const lanes = lanesOf(container);
			const from = lanes.indexOf(lane);
			const position = rowsOf(lane).indexOf(row);
			const to = adjacentLaneIndex(lanes.map(rowCountOf), from, key === next ? 1 : -1);
			event.preventDefault();
			stopRevealing();
			if (to === from) return;
			const rows = rowsOf(lanes[to]);
			if (rows.length > 0) focusRow(rows[laneRowFor(position, rows.length)]);
			else stopRevealing = revealLane(lanes[to], position, row);
		};
		// Capture, so this runs before the lane's own roving rows, which skip an event already handled.
		container.addEventListener("keydown", onKeyDown, true);
		return () => {
			container.removeEventListener("keydown", onKeyDown, true);
			stopRevealing();
		};
	}, [lanesRef]);
}

/** The strip over the lanes: the title and its counts line, the search, refresh and the switch. */
function LanesHeader({ config, nested, line }: { config: MessageFolderConfig; nested: boolean; line: string }) {
	const title = folderTitle(config);
	return (
		<GlassSheet as="header" depth="middle" className="glass-lanes-strip @container">
			<FolderHeading title={title} nested={nested} />
			<DrawerMenu />
			<div className="glass-lanes-titles">
				<p aria-hidden="true" className="glass-head-title">
					{title}
				</p>
				<p className="glass-head-meta" data-counts-line="">
					{line}
				</p>
			</div>
			<GlassToolbar className="glass-lanes-tools">
				<MailSearchInput variant="panel" />
				<ListActionsMenu glass selecting={null} emptyFolder={null} />
				<DrawerComposeButton />
				<GlassViewSwitch config={config} />
			</GlassToolbar>
		</GlassSheet>
	);
}

/**
 * Side by side: one lane per mailbox of the All mailboxes view, in the sidebar's order, under a strip with the
 * title, the counts, the search and the switch. Each lane asks for its own list once it comes into view, and the
 * heads read one counts request with the folder's per-mailbox breakdown. The lanes are the skip link's target.
 */
export function MailboxLanes({ config, selectedMessageId, nested, hidden, registerRowLookup }: MailboxLanesProps) {
	const t = useT();
	const { viewMailboxes, mailboxScope, isLoading: mailboxesLoading } = useSelectedMailbox();
	const access = useMessageAccess();
	const { query } = useMailSearch();
	const [semanticOn] = useSemanticSearchChip();
	const [conversationView] = useConversationView();
	const grouped = conversationView && config.folder !== "drafts";
	const { counts, isLoading: countsLoading } = useMessageCounts(mailboxScope, !mailboxesLoading, config.folder);
	const sideBySide = useSideBySide(config);
	useLanesShowAllMailboxes();
	// A chip's own term (is:starred) filters the lanes as a search does, but has no words to name in the strip.
	const searched = withoutChipTerms(query).trim();
	const filtered = query.trim() !== "";
	const lanesRef = useRef<HTMLDivElement>(null);
	const rowsById = useRef(new Map<string, Message>());
	const rowsByLane = useRef(new Map<string, Message[]>());
	usePageLoading(mailboxesLoading);

	const onRows = useCallback((mailboxId: string, rows: Message[]) => {
		rowsByLane.current.set(mailboxId, rows);
		rowsById.current = new Map(
			Array.from(rowsByLane.current.values()).flatMap((list) => list.map((row) => [row.id, row])),
		);
	}, []);
	// A mailbox that leaves the view takes its rows with it, so the reader never acts on a lane that is gone.
	useEffect(() => {
		const shown = new Set(viewMailboxes.map((mailbox) => mailbox.id));
		for (const id of rowsByLane.current.keys()) if (!shown.has(id)) rowsByLane.current.delete(id);
		rowsById.current = new Map(
			Array.from(rowsByLane.current.values()).flatMap((list) => list.map((row) => [row.id, row])),
		);
	}, [viewMailboxes]);
	useEffect(() => {
		registerRowLookup((messageId) => {
			const row = rowsById.current.get(messageId);
			return row ? (row.threadMessageIds ?? [row.id]) : null;
		});
		return () => registerRowLookup(null);
	}, [registerRowLookup]);

	// j and k move within the lane holding the focus (else the first), so the list's keys apply lane by lane.
	const activeLane = useMemo<RefObject<HTMLElement | null>>(
		() => ({
			get current() {
				const active = document.activeElement;
				const lane = active instanceof HTMLElement ? active.closest<HTMLElement>("[data-lane-list]") : null;
				return lane ?? lanesOf(lanesRef.current)[0] ?? null;
			},
		}),
		[],
	);
	useLaneArrows(lanesRef);
	useMessageListKeyboard({
		listRef: activeLane,
		folder: config.folder,
		glass: true,
		toggleView: sideBySide.toggle,
		messageOpen: !!selectedMessageId,
		runOnRows: (action, focusedId) => {
			const focused = focusedId ? rowsById.current.get(focusedId) : undefined;
			const { allowed, skipped } = access.split(focused ? [focused] : [], action);
			reportReadOnlySkipped(skipped, allowed.length === 0);
			if (!focused || allowed.length === 0) return;
			void runBulkMessageAction(focused.threadMessageIds ?? [focused.id], action).catch(reportListActionError);
		},
		toggleRowSelection: noop,
		extendSelection: noop,
		selectionCount: 0,
		clearSelection: noop,
		selectAllVisible: noop,
		listVisible: true,
	});

	const folderCount = counts.folders[config.folder];
	// Only the first answer is waited for: a refresh keeps the heads as they are until the next one lands.
	const countsPending = countsLoading && counts.mailboxes.length === 0;
	const line = searched
		? t("Results for “{query}” in each mailbox", { query: searched })
		: countsLine({
				// The counts are of messages, whatever the lanes group.
				unit: "messages",
				total: folderCount.total,
				unread: folderCount.unread,
				loading: countsPending,
				checkedAt: null,
			});

	return (
		<div className="glass-lanes-area" data-selection-scope="" hidden={hidden}>
			<LanesHeader config={config} nested={nested} line={line} />
			<div
				ref={lanesRef}
				className="glass-lanes"
				role="group"
				aria-label={t("Mailboxes side by side")}
				// The skip link's target (`SkipToContent`), and where focus goes when the open message leaves.
				tabIndex={-1}
				data-glass-collection=""
				data-lanes={viewMailboxes.length}
			>
				{viewMailboxes.map((mailbox) => (
					<MailboxLane
						key={mailbox.id}
						mailbox={mailbox}
						config={config}
						query={query}
						grouped={grouped}
						semantic={semanticOn}
						count={countsPending ? null : mailboxFolderCount(counts.mailboxes, mailbox.id, config.folder)}
						searching={filtered}
						selectedMessageId={selectedMessageId}
						canManage={access.canManage(mailbox.id)}
						onRows={onRows}
					/>
				))}
			</div>
		</div>
	);
}
