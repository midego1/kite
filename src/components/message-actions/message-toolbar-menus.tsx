"use client";

import * as Popover from "@radix-ui/react-popover";
import { Clock, Folder } from "lucide-react";
import { useState } from "react";
import { SnoozePicker } from "@/components/messages/snooze-picker";
import { useMailboxFolders } from "@/components/messages/use-mailbox-folders";
import { Button } from "@/components/ui/button";
import { Tooltip } from "@/components/ui/tooltip";
import { useT } from "@/lib/i18n/use-t";

/** The reader toolbar's Snooze button, with the same picker as the list rows. */
export function SnoozeToolbarButton({
	messageId,
	snoozable,
	disabled,
	iconSize,
	labelled,
}: {
	messageId: string;
	/** Only received mail in the Inbox can be snoozed. */
	snoozable: boolean;
	disabled: boolean;
	iconSize: number;
	/** With its word beside the icon, as the glass reader's tools. */
	labelled?: boolean;
}) {
	const t = useT();
	const [open, setOpen] = useState(false);
	if (!snoozable) return null;
	return (
		<Popover.Root open={open} onOpenChange={setOpen}>
			<Tooltip label={open ? null : t("Snooze")}>
				<Popover.Trigger asChild>
					<Button
						type="button"
						variant="ghost"
						size="roundedSM"
						data-labelled={labelled || undefined}
						aria-label={t("Snooze")}
						disabled={disabled}
					>
						<Clock size={iconSize} />
						{labelled && <span className="glass-tool-label">{t("Snooze")}</span>}
					</Button>
				</Popover.Trigger>
			</Tooltip>
			<Popover.Portal>
				<Popover.Content
					align="start"
					sideOffset={6}
					collisionPadding={8}
					aria-label={t("Snooze")}
					className="ui-menu z-50 w-72 rounded-xl border border-neutral-200 bg-white p-2 shadow-lg"
				>
					<SnoozePicker messageId={messageId} onSnoozed={() => setOpen(false)} />
				</Popover.Content>
			</Popover.Portal>
		</Popover.Root>
	);
}

/** The mailbox's own folders as plain buttons, for the "Move to" group of "More actions". */
export function ToolbarFolderButtons({
	mailboxId,
	onMove,
	className,
	disabled,
}: {
	mailboxId: string | null;
	onMove: (folderId: string) => void;
	className: string;
	disabled?: boolean;
}) {
	const folders = useMailboxFolders(mailboxId ?? undefined);
	return folders.map((folder) => (
		<button key={folder.id} type="button" className={className} disabled={disabled} onClick={() => onMove(folder.id)}>
			<Folder className="h-4 w-4 shrink-0" style={{ color: folder.color }} />
			<span className="truncate">{folder.name}</span>
		</button>
	));
}
