"use client";

import { useState, type ReactNode } from "react";
import { DrawerComposeButton } from "@/components/glass/drawer-compose-button";
import { DrawerMenuButton } from "@/components/glass/drawer-menu-button";
import { GlassIconButton } from "@/components/glass/kit/glass-button";
import { GlassIcon } from "@/components/glass/kit/glass-icon";
import { GlassToolbar } from "@/components/glass/kit/glass-toolbar";
import { useShellTitle } from "@/components/glass/shell-title";
import { useMailSearch } from "@/components/mail-search/mail-search-context";
import { MailSearchInput } from "@/components/mail-search/mail-search-input";
import { useSidebar } from "@/components/sidebar-state";
import { Tooltip } from "@/components/ui/tooltip";
import { useOpenAccountView } from "@/components/use-account-views";
import { useT } from "@/lib/i18n/use-t";
import { AccountViewTitle } from "./account-view-title";
import { FolderHeading } from "./folder-heading";
import { GlassListChips } from "./glass-list-chips";
import { countsLine, type CountsLineInput } from "./glass-list-header-utils";
import { GlassViewSwitch } from "./glass-view-switch";
import { ListActionsMenu } from "./list-actions-menu";
import { withoutChipTerms } from "./message-list-chips-utils";
import { DoneSelectingButton, SearchNotes, SelectAllCheckbox, SelectionToolbar } from "./message-list-header";
import type { MessageListHeaderProps } from "./message-list-header-types";
import { useSideBySide } from "./use-side-by-side";
import { folderTitle } from "./utils";

/** The rail's menu button while the rail is a drawer. The collapse button of the wide rail stays in the rail. */
export function DrawerMenu() {
	const { drawer } = useSidebar();
	return drawer ? <DrawerMenuButton /> : null;
}

/** On a phone the list's title is in the page's header, beside the menu button. */
export function useTitleInShell(title: string): boolean {
	const { mobile, drawer } = useSidebar();
	const phone = mobile && !drawer;
	useShellTitle(phone ? title : null);
	return phone;
}

/** Whether the search field takes the title's place: from the moment it is asked for until it is left with no words. */
export function useSearchField() {
	const { input } = useMailSearch();
	const [open, setOpen] = useState(false);
	const words = withoutChipTerms(input).trim() !== "";
	return { shown: open || words, words, open, setOpen };
}

/** The button the search field stands behind; `/` and the command center press it (`focus-search-field.ts`). */
export function SearchOpener({ onOpen }: { onOpen: () => void }) {
	const t = useT();
	return (
		<Tooltip label={t("Search mail")}>
			<GlassIconButton label={t("Search mail")} data-search-opener="" onClick={onOpen}>
				<GlassIcon name="search" />
			</GlassIconButton>
		</Tooltip>
	);
}

/** What the row starts with: the folder's name (an account's view its own), or the search with what it found. */
function HeadName({
	title,
	view,
	searched,
	line,
	inShell,
}: {
	title: string;
	view: ReturnType<typeof useOpenAccountView>;
	searched: string;
	line: string;
	inShell: boolean;
}) {
	const t = useT();
	return (
		<div className="glass-head-name" data-in-shell={inShell || undefined}>
			{view ? (
				<AccountViewTitle view={view} folder={title} />
			) : (
				<p aria-hidden="true" className="glass-head-title" title={searched || title}>
					{searched ? t("Results for “{query}”", { query: searched }) : title}
				</p>
			)}
			{searched && (
				<p className="glass-head-meta" data-counts-line="">
					{line}
				</p>
			)}
		</div>
	);
}

/** The list's menu and, where the rail is a drawer, New message. While rows are selected it neither selects nor empties. */
function HeadMenu({ config, selection, selecting, emptyFolder, line }: MessageListHeaderProps & { line: string }) {
	const sideBySide = useSideBySide(config);
	const bulk = selection.count > 0;
	return (
		<>
			<ListActionsMenu
				glass
				note={line}
				sideBySide={sideBySide.available ? sideBySide : null}
				selecting={bulk ? null : selecting}
				emptyFolder={bulk ? null : emptyFolder}
			/>
			<DrawerComposeButton />
		</>
	);
}

/** The row while nothing is selected. The search field, on a line of its own above it, takes the tools with it. */
function HeadRow({
	header,
	search,
	unread,
	name,
	menu,
}: {
	header: MessageListHeaderProps;
	search: ReturnType<typeof useSearchField>;
	unread: number;
	name: ReactNode;
	menu: ReactNode;
}) {
	const { config, selection, selecting, filter } = header;
	return (
		<>
			{!search.shown && <DrawerMenu />}
			{selecting.value && <SelectAllCheckbox selection={selection} />}
			{name}
			<GlassListChips filter={filter} unread={search.words ? 0 : unread} />
			<span className="glass-head-space" />
			{selecting.value ? (
				<DoneSelectingButton selecting={selecting} />
			) : (
				!search.shown && <GlassViewSwitch config={config} />
			)}
			{!search.shown && (
				<>
					<SearchOpener onOpen={() => search.setOpen(true)} />
					{menu}
				</>
			)}
		</>
	);
}

/**
 * The top of a glass folder list, one row: the title with the unread and starred filters beside it, and at the end the
 * view switch, the search and the list's menu, which also says how much the folder holds and when it was checked. The
 * search field takes the title's place while it is in use, with what it found on a line of its own. While selecting,
 * the row starts with the select-all checkbox, and the bulk actions take it over once something is selected.
 */
export function GlassListHeader(props: MessageListHeaderProps & { counts: CountsLineInput; folderUnread: number }) {
	const { config, selection, selecting, nested } = props;
	const bulk = selection.count > 0;
	const view = useOpenAccountView();
	const { query } = useMailSearch();
	const search = useSearchField();
	// A chip's own search term is not a search someone typed; an account's view keeps its own title.
	const searched = view ? "" : withoutChipTerms(query).trim();
	const title = folderTitle(config);
	const inShell = useTitleInShell(view ? view.label : title) && !view;
	const line = countsLine({ ...props.counts, searchIn: searched ? title : undefined });
	const menu = <HeadMenu {...props} line={line} />;

	return (
		<div className="glass-head @container shrink-0">
			<FolderHeading title={view ? `${view.label}, ${title}` : title} nested={nested} />
			{search.shown && (
				<GlassToolbar className="glass-head-row">
					<DrawerMenu />
					<MailSearchInput variant="panel" autoFocus={search.open} onOpenChange={search.setOpen} />
					{menu}
				</GlassToolbar>
			)}
			<SearchNotes
				semanticUnavailable={props.semanticUnavailable}
				showAllKeywordMatches={props.showAllKeywordMatches}
			/>
			{bulk ? (
				<div className="glass-head-row glass-bulk">
					<SelectAllCheckbox selection={selection} />
					<SelectionToolbar config={config} selection={selection} />
				</div>
			) : (
				(!search.shown || search.words || selecting.value) && (
					<div className="glass-head-row" data-results={searched ? "" : undefined}>
						<HeadRow
							header={props}
							search={search}
							unread={props.folderUnread}
							name={<HeadName title={title} view={view} searched={searched} line={line} inShell={inShell} />}
							menu={menu}
						/>
					</div>
				)
			)}
		</div>
	);
}
