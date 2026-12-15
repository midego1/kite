"use client";

import { ShieldX, Trash2, type LucideIcon } from "lucide-react";
import type { BulkMessageAction } from "@/app/api/messages/bulk/types";
import type { useT } from "@/lib/i18n/use-t";
import { supportsPermanentDelete } from "@/lib/messages/permanent-delete-utils";
import type { BulkMessageToolbarProps } from "./types";
import { useSelectionPaletteSource } from "./use-selection-palette-source";

export type ActionItem = {
	id: string;
	label: string;
	Icon: LucideIcon;
	action: BulkMessageAction;
	disabled?: boolean;
	destructive?: boolean;
};

export type MoveTarget = { value: string; label: string; Icon: LucideIcon };
export type MoveMenuFolder = { id: string; name: string; color: string };

/** Always in More actions, never a button of the row: spam (or its way back), phishing and Delete forever. */
export function menuOnlyActions({
	t,
	spam,
	folder,
	disabled,
}: {
	t: ReturnType<typeof useT>;
	spam: { action: string; label: string; Icon: LucideIcon };
	folder: BulkMessageToolbarProps["folder"];
	disabled?: boolean;
}): ActionItem[] {
	const items: ActionItem[] = [
		{ id: "spam", label: spam.label, Icon: spam.Icon, action: spam.action as BulkMessageAction, disabled },
	];
	// Only received mail can be reported; the server skips anything else.
	if (folder !== "sent" && folder !== "drafts")
		items.push({
			id: "phishing",
			label: t("Report phishing"),
			Icon: ShieldX,
			action: "phishing",
			disabled,
			destructive: true,
		});
	// Trash and Spam also offer the irreversible delete; the page confirms before running it.
	if (supportsPermanentDelete(folder))
		items.push({
			id: "deleteForever",
			label: t("Delete forever"),
			Icon: Trash2,
			action: "delete",
			disabled,
			destructive: true,
		});
	return items;
}

/** Offers the command palette the toolbar's actions, its Move to destinations and Report phishing. */
export function useMailSelectionPalette({
	count,
	actions,
	moveOptions,
	folders,
	immovable,
	run,
	clear,
}: {
	count: number;
	actions: ActionItem[];
	moveOptions: MoveTarget[];
	folders: MoveMenuFolder[];
	immovable: boolean;
	run: (action: BulkMessageAction, folderId?: string) => void;
	clear: () => void;
}) {
	useSelectionPaletteSource({
		count,
		actions: actions
			.filter((item) => item.id !== "phishing")
			.map(({ id, action, label, Icon, disabled, destructive }) => ({
				id,
				action,
				label,
				icon: Icon,
				disabled: !!disabled,
				destructive,
			})),
		moveTargets: immovable
			? []
			: moveOptions.map(({ value, label, Icon }) => ({ value: value as BulkMessageAction, label, icon: Icon })),
		folders: immovable ? [] : folders,
		phishing: !immovable && actions.some((item) => item.id === "phishing"),
		run,
		clear,
	});
}
