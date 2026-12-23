"use client";

import * as DropdownMenu from "@radix-ui/react-dropdown-menu";
import clsx from "clsx";
import Link from "next/link";
import { useRef } from "react";
import {
	Check,
	Columns3,
	Command,
	ListChecks,
	MoreHorizontal,
	RefreshCw,
	SlidersHorizontal,
	Trash2,
} from "lucide-react";
import { GlassIconButton } from "@/components/glass/kit/glass-button";
import { useShortcuts } from "@/components/shortcuts";
import { Button } from "@/components/ui/button";
import { Tooltip } from "@/components/ui/tooltip";
import { useT } from "@/lib/i18n/use-t";
import { getEmptyFolderLabel } from "@/lib/messages/permanent-delete-utils";
import { AllMailboxesMenuFilter } from "./all-mailboxes-menu-filter";
import type { MessageListHeaderProps } from "./message-list-header-types";

const ITEM_CLASS =
	"flex cursor-pointer items-center gap-2 rounded-lg px-3 py-2 text-sm text-neutral-700 outline-none data-[disabled]:opacity-50 data-[highlighted]:bg-neutral-100 pointer-coarse:py-3";

/** Asks the list and the counts again; mail normally arrives by itself, so this is about the view on screen. */
function refreshList() {
	window.dispatchEvent(new CustomEvent("kite:messages-changed", { detail: { changedIds: [] } }));
}

/**
 * The list header's one menu: select mode, refresh, the list settings, the command palette (the way to everything the
 * chrome no longer shows, for a pointer, so it is here with keyboard shortcuts off too) and, in Trash and Spam,
 * emptying the folder.
 * `selecting` is left out while rows are selected, which already is select mode and keeps the folder from being
 * emptied by mistake.
 * The glass list also keeps here what its one-line header has no room for: `note` (how much the folder holds and when
 * it was checked), Side by side and which mailboxes All mailboxes takes in.
 */
export function ListActionsMenu({
	glass,
	selecting,
	emptyFolder,
	note,
	sideBySide,
}: {
	glass?: boolean;
	note?: string;
	/** Left out where the view does not apply (the classic design, a user folder). */
	sideBySide?: { active: boolean; toggle: () => void } | null;
	selecting: MessageListHeaderProps["selecting"] | null;
	emptyFolder: MessageListHeaderProps["emptyFolder"];
}) {
	const t = useT();
	const label = t("List actions");
	const { openCommandPalette } = useShortcuts();
	// The palette opens once the menu has given focus back, so closing the palette returns it to the menu's button.
	const paletteAsked = useRef(false);
	const icon = <MoreHorizontal className="h-4 w-4" aria-hidden="true" />;
	return (
		<DropdownMenu.Root>
			<Tooltip label={label}>
				<DropdownMenu.Trigger asChild>
					{glass ? (
						<GlassIconButton label={label} data-list-actions="">
							{icon}
						</GlassIconButton>
					) : (
						<Button
							type="button"
							variant="ghost"
							size="sm"
							aria-label={label}
							data-list-actions=""
							className="h-8 w-8 shrink-0 p-0 text-neutral-500 hover:text-neutral-900 pointer-coarse:h-11 pointer-coarse:w-11"
						>
							{icon}
						</Button>
					)}
				</DropdownMenu.Trigger>
			</Tooltip>
			<DropdownMenu.Portal>
				<DropdownMenu.Content
					align="end"
					sideOffset={4}
					collisionPadding={8}
					className="z-[130] min-w-52 rounded-xl border border-neutral-200 bg-white p-1 shadow-lg"
					onCloseAutoFocus={() => {
						if (!paletteAsked.current) return;
						paletteAsked.current = false;
						window.setTimeout(openCommandPalette, 0);
					}}
				>
					{note && (
						<DropdownMenu.Label className="px-3 pb-2 pt-1.5 text-xs text-neutral-500" data-counts-line="">
							{note}
						</DropdownMenu.Label>
					)}
					{selecting && (
						<DropdownMenu.CheckboxItem
							checked={selecting.value}
							onCheckedChange={selecting.onChange}
							className={ITEM_CLASS}
						>
							<ListChecks className="h-4 w-4" aria-hidden="true" />
							<span className="flex-1">{t("Select messages")}</span>
							<DropdownMenu.ItemIndicator>
								<Check className="h-4 w-4" aria-hidden="true" />
							</DropdownMenu.ItemIndicator>
						</DropdownMenu.CheckboxItem>
					)}
					<DropdownMenu.Item className={ITEM_CLASS} onSelect={refreshList}>
						<RefreshCw className="h-4 w-4" aria-hidden="true" />
						{t("Refresh")}
					</DropdownMenu.Item>
					{sideBySide && (
						<DropdownMenu.CheckboxItem
							checked={sideBySide.active}
							onCheckedChange={sideBySide.toggle}
							className={ITEM_CLASS}
						>
							<Columns3 className="h-4 w-4" aria-hidden="true" />
							<span className="flex-1">{t("Side by side")}</span>
							<DropdownMenu.ItemIndicator>
								<Check className="h-4 w-4" aria-hidden="true" />
							</DropdownMenu.ItemIndicator>
						</DropdownMenu.CheckboxItem>
					)}
					{glass && <AllMailboxesMenuFilter itemClassName={ITEM_CLASS} />}
					<DropdownMenu.Item className={ITEM_CLASS} asChild>
						<Link href="/settings/inbox" prefetch={false}>
							<SlidersHorizontal className="h-4 w-4" aria-hidden="true" />
							{t("List settings")}
						</Link>
					</DropdownMenu.Item>
					<DropdownMenu.Item
						className={ITEM_CLASS}
						onSelect={() => {
							paletteAsked.current = true;
						}}
					>
						<Command className="h-4 w-4" aria-hidden="true" />
						{t("Command palette")}
					</DropdownMenu.Item>
					{emptyFolder && (
						<>
							<DropdownMenu.Separator className="my-1 h-px bg-neutral-200" />
							<DropdownMenu.Item
								className={clsx(ITEM_CLASS, "text-red-600")}
								disabled={emptyFolder.disabled}
								onSelect={emptyFolder.run}
							>
								<Trash2 className="h-4 w-4" aria-hidden="true" />
								{emptyFolder.emptying ? t("Emptying…") : getEmptyFolderLabel(emptyFolder.folder)}
							</DropdownMenu.Item>
						</>
					)}
				</DropdownMenu.Content>
			</DropdownMenu.Portal>
		</DropdownMenu.Root>
	);
}
