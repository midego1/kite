"use client";

import clsx from "clsx";
import { DrawerMenuButton } from "@/components/glass/drawer-menu-button";
import { GlassIconButton } from "@/components/glass/kit/glass-button";
import { GlassIcon } from "@/components/glass/kit/glass-icon";
import { GlassToolbar } from "@/components/glass/kit/glass-toolbar";
import { useMailSearch } from "@/components/mail-search/mail-search-context";
import { MailSearchInput } from "@/components/mail-search/mail-search-input";
import { useIsMobile } from "@/components/sidebar-mobile-utils";
import { useSidebar } from "@/components/sidebar-state";
import { Checkbox } from "@/components/ui/checkbox";
import { Tooltip } from "@/components/ui/tooltip";
import { useOpenAccountView } from "@/components/use-account-views";
import { useT } from "@/lib/i18n/use-t";
import { AccountViewTitle } from "./account-view-title";
import { FolderHeading } from "./folder-heading";
import { countsLine, type CountsLineInput } from "./glass-list-header-utils";
import { GlassViewSwitch } from "./glass-view-switch";
import { MessageListChips } from "./message-list-chips";
import { withoutChipTerms } from "./message-list-chips-utils";
import {
	DrawerComposeButton,
	EmptyFolderButton,
	ListSettingsLink,
	SearchNotes,
	SelectionToolbar,
	SelectModeButton,
} from "./message-list-header";
import type { MessageListHeaderProps } from "./message-list-header-types";
import { useIsTouchDevice } from "./use-is-touch-device";
import { folderTitle } from "./utils";

/** Asks the list and the counts again; mail normally arrives by itself, so this is about the view on screen. */
export function RefreshButton() {
	const t = useT();
	return (
		<Tooltip label={t("Refresh")}>
			<GlassIconButton label={t("Refresh")} onClick={() => window.dispatchEvent(new Event("kite:messages-changed"))}>
				<GlassIcon name="refresh" />
			</GlassIconButton>
		</Tooltip>
	);
}

/** The rail's menu button while the rail is a drawer. The collapse button of the wide rail stays in the rail. */
export function DrawerMenu() {
	const { drawer } = useSidebar();
	return drawer ? <DrawerMenuButton /> : null;
}

/**
 * The top of a glass folder list: the search field with refresh beside it, then the title with its counts line and the
 * view switch, and a row with the select-all checkbox and the chips, which the bulk actions take over while something
 * is selected. "Select" and the list settings end that row; on a phone, which has no room there, they sit by the switch.
 */
export function GlassListHeader(props: MessageListHeaderProps & { counts: CountsLineInput }) {
	const t = useT();
	const { config, selection, selecting, emptyFolder, nested, filter, screenerVisible } = props;
	const bulk = selection.count > 0;
	const touch = useIsTouchDevice();
	const phone = useIsMobile();
	const view = useOpenAccountView();
	const { query } = useMailSearch();
	// A chip's own search term is not a search someone typed; an account's view keeps its own title.
	const searched = view ? "" : withoutChipTerms(query).trim();
	const title = folderTitle(config);
	const extras = (
		<>
			{touch && !bulk && <SelectModeButton selecting={selecting} />}
			<ListSettingsLink />
		</>
	);
	return (
		<div className="glass-head @container shrink-0">
			<FolderHeading title={view ? `${view.label}, ${title}` : title} nested={nested} />
			<GlassToolbar>
				<DrawerMenu />
				<MailSearchInput variant="panel" />
				<RefreshButton />
				<DrawerComposeButton />
			</GlassToolbar>
			<div className="glass-head-titles">
				<div className="glass-head-name">
					{view ? (
						<AccountViewTitle view={view} folder={title} />
					) : (
						<p aria-hidden="true" className="glass-head-title">
							{searched ? t("Results for “{query}”", { query: searched }) : title}
						</p>
					)}
				</div>
				<div className="glass-head-actions">
					{phone && extras}
					<GlassViewSwitch config={config} />
				</div>
				<p className="glass-head-meta" data-counts-line="">
					{countsLine({ ...props.counts, searchIn: searched ? title : undefined })}
				</p>
			</div>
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
					<>
						<div className="min-w-0 flex-1">
							<MessageListChips config={config} filter={filter} screenerVisible={screenerVisible} />
						</div>
						{!phone && <div className="glass-head-actions">{extras}</div>}
					</>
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
