"use client";

import clsx from "clsx";
import { RotateCw } from "lucide-react";
import { MailSearchInput } from "@/components/mail-search/mail-search-input";
import { Checkbox } from "@/components/ui/checkbox";
import { Tooltip } from "@/components/ui/tooltip";
import { useOpenAccountView } from "@/components/use-account-views";
import { useT } from "@/lib/i18n/use-t";
import { AccountViewTitle } from "./account-view-title";
import { FolderHeading } from "./folder-heading";
import { countsLine, type CountsLineInput } from "./glass-list-header-utils";
import { GlassViewSwitch } from "./glass-view-switch";
import { MessageListChips } from "./message-list-chips";
import {
	DrawerComposeButton,
	EmptyFolderButton,
	ListSettingsLink,
	SearchNotes,
	SelectionToolbar,
	SelectModeButton,
	SidebarToggleButton,
} from "./message-list-header";
import type { MessageListHeaderProps } from "./message-list-header-types";
import { useIsTouchDevice } from "./use-is-touch-device";
import { folderTitle } from "./utils";

/** Asks the list and the counts again; mail normally arrives by itself, so this is about the view on screen. */
function RefreshButton() {
	const t = useT();
	return (
		<Tooltip label={t("Refresh")}>
			<button
				type="button"
				className="glass-tool"
				aria-label={t("Refresh")}
				onClick={() => window.dispatchEvent(new Event("kite:messages-changed"))}
			>
				<RotateCw aria-hidden="true" className="h-4 w-4" />
			</button>
		</Tooltip>
	);
}

/**
 * The top of a glass folder list: the title with its counts line, refresh and the view switch, the search field, and a
 * row with the select-all checkbox and the chips, which the bulk actions take over while something is selected.
 */
export function GlassListHeader(props: MessageListHeaderProps & { counts: CountsLineInput }) {
	const t = useT();
	const { config, selection, selecting, emptyFolder, nested, listVisible, filter, screenerVisible } = props;
	const bulk = selection.count > 0;
	const touch = useIsTouchDevice();
	const view = useOpenAccountView();
	const title = folderTitle(config);
	return (
		<div className="glass-head @container shrink-0">
			<FolderHeading title={view ? `${view.label}, ${title}` : title} nested={nested} />
			<div className="glass-head-bar">
				<div className="glass-head-toggle">
					<SidebarToggleButton listVisible={listVisible} />
				</div>
				<div className="glass-head-name">
					{view ? (
						<AccountViewTitle view={view} folder={title} />
					) : (
						<p aria-hidden="true" title={title} className="glass-head-title">
							{title}
						</p>
					)}
				</div>
				<div className="glass-head-actions">
					<RefreshButton />
					<GlassViewSwitch />
					{touch && !bulk && <SelectModeButton selecting={selecting} />}
					<ListSettingsLink />
					<DrawerComposeButton />
				</div>
				<p className="glass-head-meta" data-counts-line="">
					{countsLine(props.counts)}
				</p>
			</div>
			<MailSearchInput variant="panel" />
			<SearchNotes
				semanticUnavailable={props.semanticUnavailable}
				showAllKeywordMatches={props.showAllKeywordMatches}
			/>
			<div className={clsx("glass-head-row", bulk && "glass-bulk")}>
				<Tooltip label={t("Select all visible messages")}>
					<Checkbox
						checked={selection.allVisible}
						disabled={selection.disabled}
						onChange={(event) => selection.toggleAll(event.target.checked)}
						className="pointer-coarse:h-6 pointer-coarse:w-6"
						aria-label={t("Select all visible messages")}
					/>
				</Tooltip>
				{bulk ? (
					<SelectionToolbar config={config} selection={selection} />
				) : (
					<div className="min-w-0 flex-1">
						<MessageListChips config={config} filter={filter} screenerVisible={screenerVisible} />
					</div>
				)}
			</div>
			{/* A row of its own, so Spam and Trash keep their chips and the button its words. */}
			{emptyFolder && !bulk && (
				<div className="flex justify-end">
					<EmptyFolderButton emptyFolder={emptyFolder} />
				</div>
			)}
		</div>
	);
}
