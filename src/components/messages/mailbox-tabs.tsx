"use client";

import * as DropdownMenu from "@radix-ui/react-dropdown-menu";
import { ChevronDown } from "lucide-react";
import { useEffect, useRef, useState, type KeyboardEvent } from "react";
import { GlassSwatch } from "@/components/glass/kit/glass-tag";
import { useChooseMailbox } from "@/components/glass/use-choose-mailbox";
import { logicalArrowKey } from "@/components/interface-direction-utils";
import { useSelectedMailbox, type MailboxOption } from "@/components/mailbox-provider";
import { cachedMailboxCount } from "@/components/mailbox-provider-utils";
import { getMailboxAddress, getMailboxName } from "@/components/mailbox-selector-utils";
import type { MessageFolder } from "@/hooks/types";
import { useMessageCounts } from "@/hooks/use-message-counts";
import { useT } from "@/lib/i18n/use-t";
import { ALL_TAB, tabCounts, tabForKey, tabRoom } from "./mailbox-tabs-utils";
import { useMailboxLabelColor } from "./use-label-colors";

const PANEL_ID = "kite-mailbox-panel";
const tabId = (id: string) => `kite-mailbox-tab-${id}`;

/** What the list's scroll area carries as the panel the tabs show; nothing without tabs (`shown`, `MailboxTabs`). */
export function useMailboxPanel(shown: boolean) {
	const { mailboxes, allMailboxes, selectedMailbox } = useSelectedMailbox();
	if (!shown || mailboxes.length < 2) return undefined;
	const chosen = allMailboxes ? ALL_TAB : (selectedMailbox?.id ?? ALL_TAB);
	return { id: PANEL_ID, role: "tabpanel", "aria-labelledby": tabId(chosen) };
}

type Tab = { id: string; mailbox: MailboxOption | null; name: string; address?: string; count: string | null };

/** The mailbox's swatch and name over what the folder holds there. */
function TabText({ tab, room }: { tab: Tab; room: string }) {
	const colorOf = useMailboxLabelColor();
	return (
		<>
			<span className="glass-tab-name">
				{tab.mailbox && <GlassSwatch color={colorOf(tab.mailbox.id).value} />}
				<span dir="auto" className="glass-tab-label" data-name={tab.name}>
					<span>{tab.name}</span>
				</span>
			</span>
			{/* Room for three digits from the start, whatever the language, so a count that arrives fits and moves nothing. */}
			<span className="glass-tab-count">{tab.count}</span>
			<span className="glass-tab-room" data-room={room} />
		</>
	);
}

/** Every mailbox by its full name and address, for when the tabs do not all fit. */
function AllTabsMenu({ tabs, chosen, onChoose }: { tabs: Tab[]; chosen: string; onChoose: (tab: Tab) => void }) {
	const t = useT();
	const colorOf = useMailboxLabelColor();
	return (
		<DropdownMenu.Root>
			<DropdownMenu.Trigger asChild>
				<button type="button" className="glass-tabs-more" aria-label={t("Show all mailboxes")}>
					<ChevronDown aria-hidden="true" />
				</button>
			</DropdownMenu.Trigger>
			<DropdownMenu.Portal>
				<DropdownMenu.Content
					align="end"
					sideOffset={4}
					collisionPadding={8}
					className="ui-menu z-[130] max-h-[min(70vh,var(--radix-dropdown-menu-content-available-height))] w-72 max-w-[calc(100vw-1rem)] overflow-y-auto rounded-xl border border-neutral-200 bg-white p-1 shadow-lg"
				>
					<DropdownMenu.RadioGroup
						value={chosen}
						onValueChange={(id) => {
							const tab = tabs.find((entry) => entry.id === id);
							if (tab) onChoose(tab);
						}}
					>
						{tabs.map((tab) => (
							<DropdownMenu.RadioItem key={tab.id} value={tab.id} className="glass-tabs-item">
								{tab.mailbox ? <GlassSwatch color={colorOf(tab.mailbox.id).value} /> : <span />}
								<span className="glass-tabs-item-name">
									<span dir="auto">{tab.mailbox ? tab.name : t("All mailboxes")}</span>
									{tab.address && tab.address !== tab.name && <small dir="ltr">{tab.address}</small>}
								</span>
								<span className="glass-tab-count">{tab.count}</span>
							</DropdownMenu.RadioItem>
						))}
					</DropdownMenu.RadioGroup>
				</DropdownMenu.Content>
			</DropdownMenu.Portal>
		</DropdownMenu.Root>
	);
}

/** Whether the tabs are wider than the bar. Measured by an observer, so nothing reads layout while the list is drawn. */
function useOverflowing(count: number) {
	const barRef = useRef<HTMLDivElement>(null);
	const rowRef = useRef<HTMLDivElement>(null);
	const [overflowing, setOverflowing] = useState(false);
	useEffect(() => {
		const bar = barRef.current;
		const row = rowRef.current;
		if (!bar || !row) return;
		const observer = new ResizeObserver(() => setOverflowing(row.scrollWidth > bar.clientWidth + 1));
		observer.observe(bar);
		// A name that changes widens its tab, not the bar.
		for (const tab of row.children) observer.observe(tab);
		return () => observer.disconnect();
	}, [count]);
	return { barRef, rowRef, overflowing };
}

/**
 * The mailboxes as tabs over a glass list, "All" first: the chosen one opens into the list below it, and each says how
 * much of the folder on screen is unread there. Arrows, Home and End move the focus and Enter or Space chooses, since
 * choosing loads another list. Tabs that do not fit scroll sideways, and a button at the end lists every mailbox.
 *
 * The counts are the per-mailbox breakdown of every mailbox. With all of them in view that is the request the page
 * makes anyway; with one chosen it is asked for once the first list is on screen (`listLoading`), never before it.
 * One mailbox has nothing to choose from, so it gets no tabs, and neither does a user's own folder (the caller's part):
 * its mail is one mailbox's, whichever is chosen, and holds none of these counts.
 */
export function MailboxTabs({ folder, listLoading }: { folder: MessageFolder; listLoading: boolean }) {
	const t = useT();
	const { mailboxes, allMailboxes, selectedMailbox, hiddenMailboxIds, isLoading, mailboxScope } = useSelectedMailbox();
	const choose = useChooseMailbox();
	const [listed, setListed] = useState(false);
	if (!listed && !listLoading) setListed(true);
	const { counts, answered } = useMessageCounts(null, !isLoading && (listed || mailboxScope === null), folder);
	const { barRef, rowRef, overflowing } = useOverflowing(mailboxes.length);
	const chosen = allMailboxes ? ALL_TAB : (selectedMailbox?.id ?? ALL_TAB);

	useEffect(() => {
		if (!overflowing) return;
		// `instant`, whatever the page's own scrolling does: the tab was asked for, so it is simply there.
		document.getElementById(tabId(chosen))?.scrollIntoView({ block: "nearest", inline: "nearest" });
	}, [chosen, overflowing]);

	if (mailboxes.length < 2)
		// The list is on its way: keep the room, so the rows do not move once it is there.
		return isLoading && cachedMailboxCount() > 1 ? (
			<div aria-hidden="true" className="glass-tabs" data-empty="" />
		) : null;

	const lines = tabCounts({
		counts: answered ? counts.mailboxes : null,
		mailboxIds: mailboxes.map((mailbox) => mailbox.id),
		hiddenMailboxIds,
		folder,
	});
	const room = tabRoom(folder);
	const tabs: Tab[] = [
		{ id: ALL_TAB, mailbox: null, name: t("mailboxes|All"), count: lines[ALL_TAB] },
		...mailboxes.map((mailbox) => ({
			id: mailbox.id,
			mailbox,
			name: getMailboxName(mailbox),
			address: getMailboxAddress(mailbox),
			count: lines[mailbox.id],
		})),
	];

	/** What the tab shows, with the address its short name stands for. */
	function labelOf(tab: Tab) {
		const parts = tab.mailbox
			? [tab.name, tab.address !== tab.name && tab.address, tab.mailbox.type === "shared" && t("Shared inbox")]
			: [t("All mailboxes")];
		return [...parts, tab.count].filter(Boolean).join(", ");
	}

	function onKeyDown(event: KeyboardEvent<HTMLDivElement>) {
		if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
		const buttons = Array.from(event.currentTarget.querySelectorAll<HTMLElement>('[role="tab"]'));
		const next = tabForKey(logicalArrowKey(event.key), buttons.indexOf(event.target as HTMLElement), buttons.length);
		if (next === null) return;
		event.preventDefault();
		buttons[next].focus();
	}

	return (
		<div ref={barRef} className="glass-tabs" data-overflowing={overflowing || undefined}>
			<div
				ref={rowRef}
				role="tablist"
				aria-label={t("Mailboxes")}
				className="glass-tabs-row"
				onKeyDown={onKeyDown}
				data-mailbox-tabs=""
			>
				{tabs.map((tab) => (
					<button
						key={tab.id}
						id={tabId(tab.id)}
						type="button"
						role="tab"
						aria-selected={tab.id === chosen}
						aria-controls={PANEL_ID}
						aria-label={labelOf(tab)}
						title={tab.address}
						// One stop for Tab: the chosen tab. The arrows reach the others.
						tabIndex={tab.id === chosen ? 0 : -1}
						onClick={() => choose(tab.mailbox)}
						className="glass-tab"
					>
						<TabText tab={tab} room={room} />
					</button>
				))}
			</div>
			{overflowing && <AllTabsMenu tabs={tabs} chosen={chosen} onChoose={(tab) => choose(tab.mailbox)} />}
		</div>
	);
}
