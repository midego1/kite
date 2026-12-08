"use client";

import * as Popover from "@radix-ui/react-popover";
import { Plus, SlidersHorizontal, UsersRound } from "lucide-react";
import { usePathname, useRouter } from "next/navigation";
import { AllMailboxesFilter } from "@/components/all-mailboxes-option";
import { inboxViewNow, saveInboxView } from "@/components/glass/use-inbox-view";
import { useSelectedMailbox, type MailboxOption } from "@/components/mailbox-provider";
import { getMailboxAddress, getMailboxName } from "@/components/mailbox-selector-utils";
import { useMailboxLabelColor } from "@/components/messages/use-label-colors";
import { useSidebar } from "@/components/sidebar-state";
import { useCurrentUser } from "@/hooks/use-current-user";
import { useMessageCounts } from "@/hooks/use-message-counts";
import { useT } from "@/lib/i18n/use-t";
import { mailboxFolderCount, sumMailboxFolderCount } from "@/lib/mailboxes/mailbox-counts-utils";
import { visibleMailboxIds } from "@/lib/mailboxes/scope-utils";
import type { RailMailboxRowProps } from "./rail-mailbox-list-types";
import { mailboxFilterHref, railTint, splitSwatch } from "./rail-utils";

const SIDE_BUTTON_CLASS =
	"flex h-7 w-7 shrink-0 items-center justify-center rounded-lg text-neutral-500 hover:bg-neutral-200/60 hover:text-neutral-900 pointer-coarse:h-11 pointer-coarse:w-11";

function RailMailboxRow({ pressed, swatch, name, address, unread, shared, onSelect }: RailMailboxRowProps) {
	const t = useT();
	return (
		<button
			type="button"
			data-rail-mailbox=""
			data-nav-item=""
			aria-pressed={pressed}
			title={address}
			onClick={onSelect}
			className="flex h-9 min-w-0 flex-1 items-center gap-3 rounded-[0.625rem] px-3 text-start text-sm max-md:min-h-11 max-md:text-base"
		>
			{/* As wide as a folder's icon, so the names line up. */}
			<span aria-hidden data-rail-swatch="" className="mx-[3px] h-2.5 w-2.5 shrink-0" style={{ background: swatch }} />
			<span className="min-w-0 flex-1 truncate">{name}</span>
			{address && <span className="sr-only">{address}</span>}
			{shared && <UsersRound className="h-3.5 w-3.5 shrink-0" aria-label={t("Shared inbox")} />}
			{unread > 0 && (
				<>
					<span aria-hidden data-nav-count="" className="text-xs font-medium tabular-nums text-neutral-500">
						{unread > 99 ? "99+" : unread}
					</span>
					<span className="sr-only">{t("{count} unread in {folder}", { count: unread, folder: t("Inbox") })}</span>
				</>
			)}
		</button>
	);
}

/**
 * The mailboxes in the glass design's rail, each with the colour it has in the message list and its Inbox unread (the
 * per-mailbox breakdown of `/api/messages/counts`, the number the Inbox itself shows). Choosing one narrows what
 * is listed to it (`aria-pressed`), in the folder on screen; "All mailboxes" shows them together, with its own choice
 * of which to include.
 */
export function RailMailboxList() {
	const t = useT();
	const { selectedMailbox, setSelectedMailbox, mailboxes, allMailboxes, setAllMailboxes, hiddenMailboxIds } =
		useSelectedMailbox();
	const { setMobileOpen } = useSidebar();
	const user = useCurrentUser();
	const router = useRouter();
	const pathname = usePathname();
	const colorOf = useMailboxLabelColor();
	const { counts } = useMessageCounts(null, true, "inbox");
	if (mailboxes.length === 0) return null;
	const ids = mailboxes.map((mailbox) => mailbox.id);

	function choose(mailbox: MailboxOption | null) {
		// Choosing what is already chosen changes no route, so the drawer has to close itself.
		setMobileOpen(false);
		// Side by side is the All mailboxes view, so one mailbox is its list: also the one already chosen (an account
		// with one mailbox) and from a user folder, whose way back to the Inbox would otherwise open the lanes again.
		if (mailbox && inboxViewNow() === "lanes") saveInboxView("list");
		if (mailbox ? !allMailboxes && mailbox.id === selectedMailbox?.id : allMailboxes) return;
		if (mailbox) setSelectedMailbox(mailbox);
		setAllMailboxes(!mailbox);
		router.push(mailboxFilterHref(pathname));
	}

	return (
		<>
			<div data-nav-section="" className="mt-3 flex h-7 shrink-0 items-center justify-between ps-6 pe-4">
				<p data-nav-section-label="" className="text-xs font-medium text-neutral-500 max-md:text-sm">
					{t("Mailboxes")}
				</p>
				{user?.role === "admin" && (
					// A button, so the Admin menu's link stays the one link to Mailboxes on the page.
					<button
						type="button"
						title={t("Add mailbox")}
						aria-label={t("Add mailbox")}
						onClick={() => router.push("/mailboxes")}
						className={SIDE_BUTTON_CLASS}
					>
						<Plus className="h-4 w-4" />
					</button>
				)}
			</div>
			<div role="group" aria-label={t("Mailboxes")} data-nav-inset="" className="flex flex-col gap-px ps-3">
				{mailboxes.length > 1 && (
					<div className="flex items-center gap-1">
						<RailMailboxRow
							pressed={allMailboxes}
							swatch={splitSwatch(ids.map((id) => colorOf(id).value))}
							name={t("All mailboxes")}
							// What the view lists: a mailbox left out of it is not counted.
							unread={sumMailboxFolderCount(counts.mailboxes, visibleMailboxIds(ids, hiddenMailboxIds), "inbox").unread}
							onSelect={() => choose(null)}
						/>
						{allMailboxes && (
							<Popover.Root>
								<Popover.Trigger asChild>
									<button type="button" aria-label={t("Show in All mailboxes")} className={SIDE_BUTTON_CLASS}>
										<SlidersHorizontal className="h-4 w-4" />
									</button>
								</Popover.Trigger>
								<Popover.Portal>
									<Popover.Content
										align="start"
										sideOffset={4}
										collisionPadding={8}
										aria-label={t("Show in All mailboxes")}
										className="ui-menu z-[130] max-h-[60vh] w-64 overflow-y-auto rounded-xl border border-neutral-200 bg-white p-1.5 shadow-lg [&>fieldset]:mt-0 [&>fieldset]:border-t-0 [&>fieldset]:pt-1"
									>
										<AllMailboxesFilter />
									</Popover.Content>
								</Popover.Portal>
							</Popover.Root>
						)}
					</div>
				)}
				{mailboxes.map((mailbox) => (
					<div key={mailbox.id} className="flex">
						<RailMailboxRow
							pressed={!allMailboxes && mailbox.id === selectedMailbox?.id}
							swatch={railTint(colorOf(mailbox.id).value)}
							name={getMailboxName(mailbox)}
							address={getMailboxAddress(mailbox)}
							unread={mailboxFolderCount(counts.mailboxes, mailbox.id, "inbox").unread}
							shared={mailbox.type === "shared"}
							onSelect={() => choose(mailbox)}
						/>
					</div>
				))}
			</div>
		</>
	);
}
