"use client";

import { useOptionalMailSearch } from "@/components/mail-search/mail-search-context";
import { useViewHref } from "@/components/mail-search/use-view-href";
import { createContext, useCallback, useContext, useEffect, useEffectEvent, useMemo, useState } from "react";
import { ChevronDown, ChevronLeft, ChevronRight, ChevronUp } from "lucide-react";
import { useGlassInbox } from "@/components/glass/use-glass-inbox";
import { Button } from "@/components/ui/button";
import { Tooltip } from "@/components/ui/tooltip";
import { useSelectedMailbox } from "@/components/mailbox-provider";
import { useHotkeys, useShortcuts } from "@/components/shortcuts";
import { setMailboxScopeParam } from "@/hooks/utils";
import type {
	MessageDetailNavigationContextValue,
	MessageDetailNavigationProps,
	MessageDetailNavigationProviderProps,
	OpenedUnreadMessages,
	QueuedSteps,
	ReaderDirection,
} from "./message-detail-navigation-types";
import {
	positionRequestPath,
	readerNavigationShortcuts,
	steppedRequestPath,
	withOpenedUnread,
} from "./message-detail-navigation-utils";
import { useNavigationNeighbours, warmNavigationNeighbours } from "./use-navigation-neighbours";
import { warmNeighbourThread } from "./reader-thread";
import { ReaderPosition } from "./reader-position";
import { arrivedAt, liveSteps, queueStep, takeStep } from "./reader-step-queue-utils";
import { useConversationView } from "./use-conversation-view";
import { useOpenMessageHref } from "./client-message-open";
import { publishReaderAdvance } from "./reader-advance";
import { useT } from "@/lib/i18n/use-t";

const NavigationContext = createContext<MessageDetailNavigationContextValue | null>(null);
const NO_IDS: readonly string[] = [];
/** With data saving on nothing is fetched ahead: neither the messages next to the open one nor their neighbours. */
function savesData(): boolean {
	return !!(navigator as Navigator & { connection?: { saveData?: boolean } }).connection?.saveData;
}

export function MessageDetailNavigationProvider({ children, config, messageId }: MessageDetailNavigationProviderProps) {
	const { mailboxScope, isLoading: mailboxesLoading } = useSelectedMailbox();
	const [conversationView] = useConversationView();
	const grouped = conversationView && config.folder !== "drafts";
	// The open account view narrows the list, so Newer and Older move between the view's messages only.
	const view = useOptionalMailSearch()?.view ?? null;
	const base = useMemo(() => {
		const params = new URLSearchParams({ folder: config.folder });
		if (config.folderId) params.set("folderId", config.folderId);
		setMailboxScopeParam(params, mailboxScope);
		if (grouped) params.set("group", "thread");
		if (view) params.set("via", view);
		return params.toString();
	}, [config.folder, config.folderId, grouped, mailboxScope, view]);
	const [openedUnread, setOpenedUnread] = useState<OpenedUnreadMessages>({ key: "", ids: [] });
	const opened = openedUnread.key === base ? openedUnread.ids : NO_IDS;
	const recordUnread = useCallback(
		(id: string) => {
			setOpenedUnread((current) => {
				const ids = current.key === base ? current.ids : NO_IDS;
				const next = withOpenedUnread(ids, id);
				return next === ids && current.key === base ? current : { key: base, ids: next };
			});
		},
		[base],
	);
	const answer = useNavigationNeighbours({
		base,
		enabled: !mailboxesLoading,
		messageId: messageId ?? null,
		opened,
		recordUnread,
	});
	const neighbours = answer?.response ?? null;
	// j and k pressed before the neighbours they need are known: each is carried out in turn, also across messages.
	const [steps, setSteps] = useState<QueuedSteps | null>(null);
	const openId = messageId ?? null;
	// Adjusted while rendering, as React suggests for state that follows a prop: the step's target is open now.
	const settled = arrivedAt(steps, openId);
	if (settled !== steps) setSteps(settled);
	const queued = liveSteps(settled, openId);
	const positionPath = positionRequestPath(answer, queued);
	// What an action from the reader goes on to, while no j or k press is still on its way (`reader-advance.ts`).
	useEffect(() => {
		if (openId && neighbours && !queued) return publishReaderAdvance(openId, neighbours);
	}, [openId, neighbours, queued]);
	// Older and Newer are fetched ahead (the message with its conversation, and its own neighbours), so a step to
	// either draws from the cache and the step after it does not wait for the server. Only once the reader has the
	// open message on screen: it has then said whether the message was unread (`opened`), which is part of the
	// request made on arrival at a neighbour, so each neighbour is asked about once.
	const [shownId, setShownId] = useState<string | null>(null);
	const shown = useCallback(
		(id: string, unread: boolean) => {
			if (unread) recordUnread(id);
			setShownId(id);
		},
		[recordUnread],
	);
	const nextId = neighbours?.nextId ?? null;
	const previousId = neighbours?.previousId ?? null;
	useEffect(() => {
		if (!openId || shownId !== openId || savesData()) return;
		for (const id of [nextId, previousId]) {
			if (!id) continue;
			warmNeighbourThread(id);
			warmNavigationNeighbours(steppedRequestPath(base, id, opened));
		}
	}, [base, openId, shownId, nextId, previousId, opened]);
	const step = useCallback(
		(direction: ReaderDirection) => {
			if (openId) setSteps((current) => queueStep(current, openId, direction));
		},
		[openId],
	);
	const tookStep = useCallback(
		(at: string, target: string | null) => setSteps((current) => takeStep(current, at, target)),
		[],
	);
	const value = useMemo(
		() => ({
			messageId: openId,
			neighbours,
			base,
			positionPath,
			hrefPrefix: config.hrefPrefix,
			shown,
			queued,
			step,
			tookStep,
		}),
		[config.hrefPrefix, openId, neighbours, base, positionPath, shown, queued, step, tookStep],
	);
	return <NavigationContext.Provider value={value}>{children}</NavigationContext.Provider>;
}

/** The list the open message was opened from, or null outside a folder layout. */
export function useMessageListHref(): string | null {
	return useContext(NavigationContext)?.hrefPrefix ?? null;
}

export function MessageDetailNavigation({ messageId, unread }: MessageDetailNavigationProps) {
	const t = useT();
	const context = useContext(NavigationContext);
	const openHref = useOpenMessageHref();
	const viewHref = useViewHref();
	const { shortcutsEnabled } = useShortcuts();
	const glass = useGlassInbox();
	const shown = context?.shown;
	useEffect(() => shown?.(messageId, unread), [shown, messageId, unread]);
	const neighbours = context?.messageId === messageId ? context.neighbours : null;
	const previousId = neighbours?.previousId ?? null;
	const nextId = neighbours?.nextId ?? null;
	const open = (id: string | null) => {
		if (id && context) openHref(viewHref(`${context.hrefPrefix}/${id}`));
	};
	// j and k go through the provider's queue, so a press before the neighbours are known (here, or on the message
	// a step is still on its way to) is carried out once they are, one step per message.
	const queued = context?.queued ?? null;
	const waiting = queued?.at === messageId ? queued.directions[0] : undefined;
	const carryOut = useEffectEvent((direction: ReaderDirection) => {
		const target = direction === "older" ? nextId : previousId;
		context?.tookStep(messageId, target);
		open(target);
	});
	useEffect(() => {
		if (waiting && neighbours) carryOut(waiting);
	}, [neighbours, waiting, queued]);
	useHotkeys(
		readerNavigationShortcuts((direction) => context?.step(direction)),
		{
			enabled: shortcutsEnabled && !!context,
		},
	);
	if (!context) return null;
	// The glass reader steps up and down the list; the classic one left and right.
	const Newer = glass ? ChevronUp : ChevronLeft;
	const Older = glass ? ChevronDown : ChevronRight;

	return (
		<div className="flex shrink-0 items-center gap-1 text-neutral-500 max-md:gap-0.5" data-reader-nav>
			{/* Keyed by the folder view, so another view's number is never shown for this one. */}
			<ReaderPosition key={context.base} path={context.positionPath} neighbours={neighbours} />
			<Tooltip label={shortcutsEnabled ? t("Newer email (k)") : t("Newer email")}>
				<Button
					type="button"
					variant="ghost"
					size="roundedSM"
					aria-label={t("Newer email")}
					disabled={!previousId}
					onClick={() => open(previousId)}
				>
					<Newer size={18} className={glass ? undefined : "rtl:-scale-x-100"} />
				</Button>
			</Tooltip>
			<Tooltip label={shortcutsEnabled ? t("Older email (j)") : t("Older email")}>
				<Button
					type="button"
					variant="ghost"
					size="roundedSM"
					aria-label={t("Older email")}
					disabled={!nextId}
					onClick={() => open(nextId)}
				>
					<Older size={18} className={glass ? undefined : "rtl:-scale-x-100"} />
				</Button>
			</Tooltip>
		</div>
	);
}
