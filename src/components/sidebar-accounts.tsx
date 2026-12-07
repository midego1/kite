"use client";

import { useRouter } from "next/navigation";
import { Check, PanelLeft, Plus } from "lucide-react";
import { useSelectedMailbox } from "@/components/mailbox-provider";
import { useCurrentUser } from "@/hooks/use-current-user";
import { cn } from "@/lib/utils";
import { getMailboxAddress } from "./mailbox-selector-utils";
import { LabelDot } from "./messages/label-dot";
import { useMailboxLabelColor } from "./messages/use-label-colors";
import { MailboxAvatar } from "./sidebar-mailbox-switcher";
import { AllMailboxesSquare } from "./all-mailboxes-option";
import { useSidebar } from "./sidebar-state";
import { RAIL_ICON_SIZE, RAIL_ITEM_CLASS, RAIL_TOOLTIP_CLASS } from "./sidebar-rail-utils";
import { Tooltip } from "./ui/tooltip";
import { useT } from "@/lib/i18n/use-t";

/** Mailboxes shown as squares at the top of the sidebar; the rest stay in the switcher's list. */
const MAX_MAILBOX_SQUARES = 4;

export function CollapseButton() {
	const t = useT();
	const { minimal, toggle, mobile, toggleInListHeader } = useSidebar();
	// On phones the sidebar is a sheet with its own close button; a message list header carries the toggle itself
	// while the sidebar is expanded (the icon rail always keeps its own Expand button).
	if (mobile || (toggleInListHeader && !minimal)) return null;
	const label = minimal ? t("Expand menu") : t("Collapse menu");
	return (
		<Tooltip label={label} placement="right" className={minimal ? RAIL_TOOLTIP_CLASS : undefined}>
			<button
				type="button"
				onClick={toggle}
				aria-label={label}
				className={cn(
					"flex shrink-0 items-center justify-center text-neutral-500 hover:bg-neutral-200/60 hover:text-neutral-900",
					minimal ? RAIL_ITEM_CLASS : "h-8 w-8 rounded-lg",
				)}
			>
				<PanelLeft size={minimal ? RAIL_ICON_SIZE : 16} className="rtl:-scale-x-100" />
			</button>
		</Tooltip>
	);
}

/**
 * The top of the mail sidebar, after Zero's account row: one square per mailbox (the current one checked), a
 * "+" for admins and the collapse button (unless the page's list header has it). The account menu sits at the
 * bottom of the sidebar. In the icon rail only the collapse button stays.
 */
export function SidebarAccounts() {
	const t = useT();
	const { selectedMailbox, setSelectedMailbox, mailboxes, allMailboxes, setAllMailboxes } = useSelectedMailbox();
	const { minimal } = useSidebar();
	const user = useCurrentUser();
	const router = useRouter();
	const colorOf = useMailboxLabelColor();
	if (minimal) {
		return (
			<div className="mb-3 flex flex-col items-center">
				<CollapseButton />
			</div>
		);
	}
	const squares = mailboxes.slice(0, MAX_MAILBOX_SQUARES);
	return (
		<div className="mb-3 flex h-10 items-center gap-1.5 px-2">
			<AllMailboxesSquare
				onSelect={() => {
					if (allMailboxes) return;
					setAllMailboxes(true);
					router.push("/inbox");
				}}
			/>
			{squares.map((mailbox) => {
				const active = !allMailboxes && mailbox.id === selectedMailbox?.id;
				return (
					// A title rather than a Tooltip: the first stop in the phone menu must leave Escape to the sheet.
					<button
						key={mailbox.id}
						type="button"
						title={getMailboxAddress(mailbox)}
						aria-label={t("Open {mailbox}", { mailbox: getMailboxAddress(mailbox) })}
						aria-pressed={active}
						onClick={() => {
							if (active) return;
							setSelectedMailbox(mailbox);
							setAllMailboxes(false);
							router.push("/inbox");
						}}
						className={cn(
							"relative flex h-8 w-8 items-center justify-center rounded-lg pointer-coarse:h-11 pointer-coarse:w-11",
							active ? "ring-1 ring-neutral-300" : "opacity-70 hover:opacity-100",
						)}
					>
						<MailboxAvatar mailbox={mailbox} className="h-7 w-7 rounded-md text-xs" />
						{/* The colour of this mailbox's dot in the message list, so the dot is recognisable here. */}
						<LabelDot
							color={colorOf(mailbox.id).value}
							className="absolute -end-0.5 -top-0.5 ring-2 ring-[var(--background)]"
						/>
						{active && (
							<span className="absolute -bottom-1 -end-1 flex h-3.5 w-3.5 items-center justify-center rounded-full bg-blue-500 ring-2 ring-[var(--background)]">
								<Check className="h-2.5 w-2.5 text-[#fff]" strokeWidth={3} />
							</span>
						)}
					</button>
				);
			})}
			{user?.role === "admin" && (
				// A button, so the Admin menu's link stays the one link to Mailboxes on the page.
				<button
					type="button"
					title={t("Add mailbox")}
					aria-label={t("Add mailbox")}
					onClick={() => router.push("/mailboxes")}
					className="flex h-8 w-8 items-center justify-center rounded-lg bg-neutral-100 text-neutral-500 hover:bg-neutral-200 hover:text-neutral-900 pointer-coarse:h-11 pointer-coarse:w-11"
				>
					<Plus size={16} />
				</button>
			)}
			<span className="flex-1" />
			<CollapseButton />
		</div>
	);
}
