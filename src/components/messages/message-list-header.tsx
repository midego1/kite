"use client";

import { useLayoutEffect } from "react";
import { PanelLeft, SquarePen } from "lucide-react";
import { useCompose } from "@/components/compose/compose-context";
import { DrawerMenuButton } from "@/components/glass/drawer-menu-button";
import { MailSearchInput } from "@/components/mail-search/mail-search-input";
import { useSidebar } from "@/components/sidebar-state";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Tooltip } from "@/components/ui/tooltip";
import { BulkMessageToolbar } from "./bulk-message-toolbar";
import { useOpenAccountView } from "@/components/use-account-views";
import { AccountViewTitle } from "./account-view-title";
import { FolderHeading } from "./folder-heading";
import { ListActionsMenu } from "./list-actions-menu";
import type { MessageListHeaderProps } from "./message-list-header-types";
import { MessageListChips } from "./message-list-chips";
import { folderTitle, getSelectionToolbarFolder } from "./utils";
import { useT } from "@/lib/i18n/use-t";

/** New message beside the list while the rail, which holds it, is a drawer. Phones have the floating button instead. */
export function DrawerComposeButton() {
	const t = useT();
	const { drawer } = useSidebar();
	const { openComposer } = useCompose();
	if (!drawer) return null;
	return (
		<Tooltip label={t("Compose new email")}>
			<Button
				type="button"
				variant="ghost"
				size="sm"
				data-glass-compose=""
				aria-label={t("Compose new email")}
				onClick={() => openComposer()}
				className="h-8 w-8 shrink-0 p-0 pointer-coarse:h-11 pointer-coarse:w-11 max-md:hidden"
			>
				<SquarePen className="h-4 w-4" />
			</Button>
		</Tooltip>
	);
}

/**
 * Zero's panel icon at the left of the title: collapses the expanded sidebar to its icon rail (desktop only). It
 * tells the sidebar header to drop its own button while it is here; the collapsed rail keeps its Expand button.
 */
function SidebarToggleButton({ listVisible }: { listVisible: boolean }) {
	const t = useT();
	const { minimal, mobile, drawer, toggle, setToggleInListHeader } = useSidebar();
	// A hidden list panel stays mounted, so it must not claim a toggle nobody can see.
	const shown = !minimal && !mobile && listVisible;
	useLayoutEffect(() => {
		setToggleInListHeader(shown);
		return () => setToggleInListHeader(false);
	}, [shown, setToggleInListHeader]);
	if (drawer) return <DrawerMenuButton />;
	if (!shown) return null;
	return (
		<Tooltip label={t("Collapse menu")}>
			<Button
				type="button"
				variant="ghost"
				size="sm"
				aria-label={t("Collapse menu")}
				onClick={toggle}
				className="h-8 w-8 shrink-0 p-0 text-neutral-500 hover:text-neutral-900 max-md:hidden"
			>
				<PanelLeft className="h-4 w-4 rtl:-scale-x-100" />
			</Button>
		</Tooltip>
	);
}

/** The bulk actions of the selected rows. */
export function SelectionToolbar({ config, selection }: Pick<MessageListHeaderProps, "config" | "selection">) {
	return (
		<BulkMessageToolbar
			selectedCount={selection.count}
			hasUnreadSelection={selection.hasUnread}
			onAction={selection.run}
			onClearSelection={selection.clear}
			pending={selection.pending}
			folder={getSelectionToolbarFolder(config)}
			mailboxIds={selection.mailboxIds}
			hasDraftSelection={selection.hasDrafts}
			hasPendingSendSelection={selection.hasPendingSend}
		/>
	);
}

/** Leaves select mode while nothing is selected; once something is, "Clear selection" is in the toolbar. */
export function DoneSelectingButton({ selecting }: Pick<MessageListHeaderProps, "selecting">) {
	const t = useT();
	return (
		<Button
			type="button"
			variant="ghost"
			size="sm"
			onClick={() => selecting.onChange(false)}
			aria-label={t("Done selecting")}
			className="h-8 shrink-0 px-2 text-sm font-medium text-blue-700 pointer-coarse:h-11"
		>
			{t("Done")}
		</Button>
	);
}

/** Checks every row on screen. It shows only while selecting. */
export function SelectAllCheckbox({ selection }: Pick<MessageListHeaderProps, "selection">) {
	const t = useT();
	return (
		<Tooltip label={t("Select all visible messages")}>
			<Checkbox
				checked={selection.allVisible}
				disabled={selection.disabled}
				onChange={(event) => selection.toggleAll(event.target.checked)}
				// A fingertip needs a bigger target than a mouse pointer does; the header's own gap
				// around it has the room for it without crowding its neighbors.
				className="pointer-coarse:h-6 pointer-coarse:w-6"
				aria-label={t("Select all visible messages")}
			/>
		</Tooltip>
	);
}

/** What a search says under its field when it shows less than everything. */
export function SearchNotes({
	semanticUnavailable,
	showAllKeywordMatches,
}: Pick<MessageListHeaderProps, "semanticUnavailable" | "showAllKeywordMatches">) {
	const t = useT();
	return (
		<>
			{semanticUnavailable && (
				<p className="text-xs text-neutral-500">
					{t("Showing keyword matches only — search by meaning is unavailable right now.")}
				</p>
			)}
			{showAllKeywordMatches && (
				<p className="text-xs text-neutral-500">
					<button
						type="button"
						onClick={showAllKeywordMatches.run}
						className="font-medium text-blue-700 underline-offset-2 hover:underline"
					>
						{t("Show all {count} keyword matches", { count: showAllKeywordMatches.count })}
					</button>
				</p>
			)}
		</>
	);
}

/**
 * The top of a folder list: the sidebar toggle, the title and one menu (`ListActionsMenu`), then the search field and
 * the Unread and Starred chips. The select-all checkbox shows only while selecting, and the bulk toolbar replaces the
 * title once something is selected.
 */
export function MessageListHeader({
	config,
	nested,
	selection,
	selecting,
	filter,
	emptyFolder,
	listVisible,
	semanticUnavailable,
	showAllKeywordMatches,
}: MessageListHeaderProps) {
	const bulk = selection.count > 0;
	const view = useOpenAccountView();
	return (
		<div className="@container shrink-0">
			<div data-list-title-row="" className="flex h-14 items-center gap-2 border-b border-neutral-200 px-3">
				<FolderHeading title={view ? `${view.label}, ${folderTitle(config)}` : folderTitle(config)} nested={nested} />
				<SidebarToggleButton listVisible={listVisible} />
				{(bulk || selecting.value) && <SelectAllCheckbox selection={selection} />}
				{bulk ? (
					<SelectionToolbar config={config} selection={selection} />
				) : view ? (
					<AccountViewTitle view={view} folder={folderTitle(config)} />
				) : (
					<p
						aria-hidden="true"
						title={folderTitle(config)}
						className="min-w-0 truncate text-base font-medium text-neutral-900"
					>
						{folderTitle(config)}
					</p>
				)}
				{!bulk && (
					<div className="ms-auto flex shrink-0 items-center gap-1">
						{selecting.value && <DoneSelectingButton selecting={selecting} />}
						<ListActionsMenu selecting={selecting} emptyFolder={emptyFolder} />
						<DrawerComposeButton />
					</div>
				)}
			</div>
			<div className="flex flex-col gap-3 px-3 pb-2 pt-3">
				<MailSearchInput variant="panel" />
				<SearchNotes semanticUnavailable={semanticUnavailable} showAllKeywordMatches={showAllKeywordMatches} />
				<MessageListChips filter={filter} />
			</div>
		</div>
	);
}
