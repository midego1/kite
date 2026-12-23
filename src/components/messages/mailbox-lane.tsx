"use client";

import { useEffect, useId, useRef, useState, type CSSProperties } from "react";
import { GlassSheet } from "@/components/glass/glass-sheet";
import { GlassBone } from "@/components/glass/kit/glass-bone";
import { GlassButton } from "@/components/glass/kit/glass-button";
import { GlassSwatch } from "@/components/glass/kit/glass-tag";
import type { MailboxOption } from "@/components/mailbox-provider";
import { getMailboxAddress, getMailboxName } from "@/components/mailbox-selector-utils";
import type { FolderCount, Message } from "@/hooks/types";
import { useKeyChanged } from "@/hooks/use-synced-state";
import { useMessages } from "@/hooks/use-messages";
import { useT } from "@/lib/i18n/use-t";
import { emptyCopy } from "./glass-list-states-utils";
import { laneHasMore, laneHeadCount, LANE_PAGE, laneTabWidth, nextLaneLimit } from "./mailbox-lanes-utils";
import { MessageListRow } from "./message-list-row";
import type { MessageFolderConfig } from "./types";
import { useListOpenedRead } from "./use-list-opened-read";
import { useMailboxLabelColor } from "./use-label-colors";
import { useMessageListDensity } from "./use-reading-layout";
import { useRovingRows } from "./use-roving-rows";
import { runBulkMessageAction } from "./utils";
import { confirmReportSpam } from "./spam-report";

const SKELETON_ROWS = 4;
const noop = () => undefined;

type MailboxLaneProps = {
	mailbox: MailboxOption;
	config: MessageFolderConfig;
	query: string;
	grouped: boolean;
	semantic: boolean;
	/** The mailbox's numbers in this folder, or null while the counts load. */
	count: FolderCount | null;
	/** A search is on: the head counts matches instead. */
	searching: boolean;
	selectedMessageId: string | undefined;
	canManage: boolean;
	/** Tells the lanes which rows this lane shows, for the reader's moves and the keys. */
	onRows: (mailboxId: string, rows: Message[]) => void;
};

/**
 * Whether the element has come into view once: a lane scrolled out of sight asks for nothing until it is shown.
 * Clipping by the lanes' own scroller counts, so a lane past the edge stays unloaded.
 */
function useSeenOnce(ref: React.RefObject<HTMLElement | null>): boolean {
	// Without an observer (an old browser) every lane loads at once.
	const [seen, setSeen] = useState(() => typeof IntersectionObserver === "undefined");
	useEffect(() => {
		const element = ref.current;
		if (seen || !element) return;
		const observer = new IntersectionObserver((entries) => {
			if (entries.some((entry) => entry.isIntersecting)) setSeen(true);
		});
		observer.observe(element);
		return () => observer.disconnect();
	}, [ref, seen]);
	return seen;
}

function LaneSkeleton() {
	return (
		<div aria-hidden="true" data-glass-skeleton="">
			{Array.from({ length: SKELETON_ROWS }, (_, index) => (
				<div key={index} className="glass-skeleton-row glass-lane-bones">
					<GlassBone className="glass-bone-dot" />
					<GlassBone style={{ width: `${55 + ((index * 37) % 35)}%` }} />
					<GlassBone style={{ width: `${70 + ((index * 53) % 25)}%` }} />
					<GlassBone style={{ width: `${80 + ((index * 29) % 18)}%` }} />
				</div>
			))}
		</div>
	);
}

/**
 * The lane's head, which is the mailbox's tab of the list view opened out into a column: its swatch and name over its
 * one count. The name names the lane; its address and the count describe it, so a screen reader hears which mailbox it
 * is on entering it. The count's line keeps its height until the number is there.
 */
function LaneHead({
	mailbox,
	headCount,
	titleId,
	addressId,
	countId,
}: {
	mailbox: MailboxOption;
	headCount: string | null;
	titleId: string;
	addressId: string;
	countId: string;
}) {
	const colorOf = useMailboxLabelColor();
	const address = getMailboxAddress(mailbox);
	const name = getMailboxName(mailbox);
	return (
		<div className="glass-lane-head">
			<div className="glass-lane-name">
				<GlassSwatch color={colorOf(mailbox.id).value} />
				<h2
					id={titleId}
					dir="auto"
					className="glass-lane-title"
					title={name === address ? address : `${name} (${address})`}
				>
					{name}
				</h2>
			</div>
			{name !== address && (
				<span id={addressId} className="sr-only">
					{address}
				</span>
			)}
			<div className="glass-lane-counts">
				{headCount && (
					<span id={countId} data-lane-count="">
						{headCount}
					</span>
				)}
			</div>
		</div>
	);
}

/**
 * One mailbox's column of the side-by-side view: its own list of the folder, one request (and one more per "Load
 * more"), with its own loading, empty and search line. Rows are the glass rows, stacked, without the mailbox tag (the
 * head says it) and without a checkbox: selecting several stays in the list view.
 */
export function MailboxLane(props: MailboxLaneProps) {
	const { mailbox, config, query, grouped, semantic, selectedMessageId, onRows } = props;
	const t = useT();
	const titleId = useId();
	const addressId = useId();
	const countId = useId();
	const scrollRef = useRef<HTMLDivElement>(null);
	const listRef = useRef<HTMLDivElement>(null);
	const seen = useSeenOnce(scrollRef);
	const [limit, setLimit] = useState(LANE_PAGE);
	const [density] = useMessageListDensity();
	if (useKeyChanged([query, config.folder, grouped, semantic].join("\u0000"))) setLimit(LANE_PAGE);
	const { messages, isLoading, total, updateMessages } = useMessages(
		config.folder,
		mailbox.id,
		{ query, limit, group: grouped ? "thread" : undefined, semantic },
		seen,
	);
	const noteOpenedRead = useListOpenedRead(messages, updateMessages, noop);
	useRovingRows(listRef, true, { tabWithinRow: true });
	useEffect(() => onRows(mailbox.id, messages), [mailbox.id, messages, onRows]);
	const loading = !seen || isLoading;
	const headCount = props.searching
		? loading
			? null
			: t("{count, plural, one {# match} other {# matches}}", { count: total })
		: laneHeadCount(config.folder, props.count);
	const empty = !loading && messages.length === 0;
	// Only ids that are on screen: the address when it says more than the name, the count once it is known.
	const describedBy =
		[getMailboxName(mailbox) !== getMailboxAddress(mailbox) && addressId, headCount && countId]
			.filter(Boolean)
			.join(" ") || undefined;
	const copy = emptyCopy(config.folder, false, props.searching);
	return (
		<GlassSheet
			as="section"
			depth="middle"
			className="glass-lane glass-list"
			data-lane={mailbox.id}
			// The head names the lane and its list. Only the lane is described by the address and the count: on the list
			// too they would be announced twice.
			aria-labelledby={titleId}
			aria-describedby={describedBy}
			aria-busy={loading || undefined}
			style={{ "--lane-tab": `${laneTabWidth(getMailboxName(mailbox))}rem` } as CSSProperties}
		>
			<LaneHead mailbox={mailbox} headCount={headCount} titleId={titleId} addressId={addressId} countId={countId} />
			<div ref={scrollRef} className="glass-lane-scroll" data-density={density}>
				<div ref={listRef} role="list" data-lane-list="" aria-labelledby={titleId} className="outline-none">
					{messages.map((message) => (
						<MessageListRow
							key={message.id}
							lane
							message={message}
							config={config}
							selected={false}
							active={message.id === selectedMessageId}
							compact
							density={density}
							hoverActions
							labels="off"
							canManage={props.canManage}
							onSelectedChange={noop}
							onOpenedRead={noteOpenedRead}
							onMessageAction={async (messageId, action, folderId) => {
								if (action === "spam" && !(await confirmReportSpam(1))) return;
								await runBulkMessageAction(
									message.threadMessageIds ?? [messageId],
									action,
									action !== "read" && action !== "unread",
									folderId,
								);
							}}
							dragMessageIds={message.threadMessageIds ?? [message.id]}
						/>
					))}
				</div>
				{loading && messages.length === 0 && <LaneSkeleton />}
				{empty && <p className="glass-lane-empty">{t(copy.title)}</p>}
				{laneHasMore(messages.length, total, limit) && (
					<div className="glass-lane-more">
						<GlassButton onClick={() => setLimit(nextLaneLimit)} disabled={isLoading}>
							{t("Load more")}
						</GlassButton>
					</div>
				)}
			</div>
		</GlassSheet>
	);
}
