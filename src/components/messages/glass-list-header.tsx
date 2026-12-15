"use client";

import clsx from "clsx";
import { DrawerComposeButton } from "@/components/glass/drawer-compose-button";
import { DrawerMenuButton } from "@/components/glass/drawer-menu-button";
import { GlassToolbar } from "@/components/glass/kit/glass-toolbar";
import { useMailSearch } from "@/components/mail-search/mail-search-context";
import { MailSearchInput } from "@/components/mail-search/mail-search-input";
import { useSidebar } from "@/components/sidebar-state";
import { useOpenAccountView } from "@/components/use-account-views";
import { useT } from "@/lib/i18n/use-t";
import { AccountViewTitle } from "./account-view-title";
import { FolderHeading } from "./folder-heading";
import { countsLine, type CountsLineInput } from "./glass-list-header-utils";
import { GlassViewSwitch } from "./glass-view-switch";
import { ListActionsMenu } from "./list-actions-menu";
import { MessageListChips } from "./message-list-chips";
import { withoutChipTerms } from "./message-list-chips-utils";
import { DoneSelectingButton, SearchNotes, SelectAllCheckbox, SelectionToolbar } from "./message-list-header";
import type { MessageListHeaderProps } from "./message-list-header-types";
import { folderTitle } from "./utils";

/** The rail's menu button while the rail is a drawer. The collapse button of the wide rail stays in the rail. */
export function DrawerMenu() {
	const { drawer } = useSidebar();
	return drawer ? <DrawerMenuButton /> : null;
}

/**
 * The top of a glass folder list: the search field with the list's menu beside it, the title with the view switch and
 * its counts line, and the chips. While selecting, the row starts with the select-all checkbox, and the bulk actions take it over once
 * something is selected.
 */
export function GlassListHeader(props: MessageListHeaderProps & { counts: CountsLineInput }) {
	const t = useT();
	const { config, selection, selecting, emptyFolder, nested, filter } = props;
	const bulk = selection.count > 0;
	const view = useOpenAccountView();
	const { query } = useMailSearch();
	// A chip's own search term is not a search someone typed; an account's view keeps its own title.
	const searched = view ? "" : withoutChipTerms(query).trim();
	const title = folderTitle(config);
	return (
		<div className="glass-head @container shrink-0">
			<FolderHeading title={view ? `${view.label}, ${title}` : title} nested={nested} />
			<GlassToolbar>
				<DrawerMenu />
				<MailSearchInput variant="panel" />
				{/* While rows are selected the menu has neither select mode nor emptying the folder. */}
				<ListActionsMenu glass selecting={bulk ? null : selecting} emptyFolder={bulk ? null : emptyFolder} />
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
				{(bulk || selecting.value) && <SelectAllCheckbox selection={selection} />}
				{bulk ? (
					<SelectionToolbar config={config} selection={selection} />
				) : (
					<>
						<div className="min-w-0 flex-1">
							<MessageListChips filter={filter} />
						</div>
						{selecting.value && <DoneSelectingButton selecting={selecting} />}
					</>
				)}
			</div>
		</div>
	);
}
