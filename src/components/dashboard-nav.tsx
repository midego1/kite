"use client";

import type { ReactNode } from "react";
import { usePathname } from "next/navigation";
import { Archive, Clock, FileText, Inbox, Send, ShieldAlert, SquarePen, Star, Trash2 } from "lucide-react";
import { useSelectedMailbox } from "@/components/mailbox-provider";
import { useShortcuts } from "@/components/shortcuts";
import type { MessageCounts, MessageFolder } from "@/hooks/types";
import { useMessageCounts } from "@/hooks/use-message-counts";
import { useForYouNav } from "./for-you-nav";
import { useScreenerNav } from "./screener/screener-nav";
import { useModuleSidebarLinks } from "./modules/module-sidebar-links";
import { NavItem } from "./components-nav";
import { CreateFolderButton } from "./folders/create-folder-button";
import { FolderNavItem } from "./folders/folder-nav-item";
import { useNavFolders } from "./folders/use-nav-folders";
import type { NavLink } from "./components-nav-types";
import type { CustomFolder } from "./dashboard-nav-types";
import { getFolderNavCount, moveMessagesToSystemFolder } from "./dashboard-nav-utils";
import { AllMailboxesFolders } from "./all-mailboxes-folders";
import { useAllMailboxesNav } from "./use-all-mailboxes-nav";
import { NavSectionHeader, NavSectionLabel, useSectionOpen } from "./nav-section-header";
import { ReorderableList } from "./reorderable-list";
import { useAccountViews } from "./use-account-views";
import { SidebarScaffold } from "./sidebar-scaffold";
import { NavAfterFolders, NavHeader, NavIntro, NavPinned, navFooter, navLayoutKey } from "./dashboard-nav-sections";
import { useSidebar } from "./sidebar-state";
import { RailMore } from "./glass/rail-more";
import { useGlass } from "./glass/use-glass-inbox";
import { useT } from "@/lib/i18n/use-t";
import { msg } from "@/lib/i18n/translator";
import { isActiveNavPath } from "@/lib/utils";

const compose = { href: "/compose", label: msg("New email"), icon: SquarePen, primary: true };

type FolderLink = {
	href: string;
	label: ReturnType<typeof msg>;
	icon: typeof Inbox;
	folder: MessageFolder;
	/** Dropping mail on the link moves it there. */
	drop?: "archive" | "spam" | "trash";
};

const MAIN_LINKS: FolderLink[] = [
	{ href: "/inbox", label: msg("Inbox"), icon: Inbox, folder: "inbox" },
	{ href: "/starred", label: msg("Starred"), icon: Star, folder: "starred" },
	{ href: "/snoozed", label: msg("Snoozed"), icon: Clock, folder: "snoozed" },
	{ href: "/sent", label: msg("Sent"), icon: Send, folder: "sent" },
	{ href: "/drafts", label: msg("Drafts"), icon: FileText, folder: "drafts" },
];

// These, the Screener and "For you" sit in the folding "More" section.
const MORE_LINKS: FolderLink[] = [
	{ href: "/archived", label: msg("Archived"), icon: Archive, folder: "archived", drop: "archive" },
	{ href: "/spam", label: msg("Spam"), icon: ShieldAlert, folder: "spam", drop: "spam" },
	{ href: "/trash", label: msg("Trash"), icon: Trash2, folder: "trash", drop: "trash" },
];

const MORE_OPEN_KEY = "kite:nav:more-open";
const FOLDERS_OPEN_KEY = "kite:nav:folders-section-open";

const toItem = (link: NavLink) => ({ id: link.href!, node: <NavItem link={link} /> });

export function DashboardNav({
	className,
	assistantToggle,
	accountMenu,
	notices,
}: {
	className?: string;
	/** The assistant's item, listed under "More" only while keyboard shortcuts are off. */
	assistantToggle?: ReactNode;
	accountMenu?: ReactNode;
	/** Operational and setup notices, shown above Settings on wider screens. */
	notices?: ReactNode;
}) {
	const t = useT();
	const { minimal } = useSidebar();
	// The glass design's rail has its own order (`dashboard-nav-sections.tsx`).
	const glass = useGlass();
	const pathname = usePathname();
	const [moreOpen, toggleMore, peekMore] = useSectionOpen(MORE_OPEN_KEY, false);
	const [foldersOpen, toggleFolders, peekFolders] = useSectionOpen(FOLDERS_OPEN_KEY, false);
	const { selectedMailbox, isLoading, allMailboxes, mailboxScope } = useSelectedMailbox();
	const { counts } = useMessageCounts(mailboxScope, !isLoading);
	const forYou = useForYouNav();
	const { screenerMailbox, folderTarget } = useAllMailboxesNav();
	const screener = useScreenerNav(screenerMailbox, counts.folders);
	const accountViews = useAccountViews();
	// Calendar and Drive are always listed. The other module pages and the assistant are in the command palette;
	// without its key (shortcuts off) "More" lists them too.
	const { shortcutsEnabled, shortcutsPreferenceLoading } = useShortcuts();
	const noPaletteKey = !shortcutsPreferenceLoading && !shortcutsEnabled;
	const moduleLinks = useModuleSidebarLinks(noPaletteKey);
	const { folders, addFolder } = useNavFolders(selectedMailbox?.id ?? null, allMailboxes);

	const folderLink = ({ folder, drop, label, ...entry }: FolderLink): NavLink => ({
		...entry,
		label: t(label),
		preloadMessages: true,
		count: getFolderNavCount(folder, counts.folders),
		...(drop ? { onMessageDrop: (ids: string[]) => void moveMessagesToSystemFolder(ids, drop) } : {}),
		// An account's view is the Inbox too; only the view's own row is highlighted then.
		...(folder === "inbox" && accountViews.active ? { active: false } : {}),
	});
	const mainLinks = MAIN_LINKS.map(folderLink);
	const moreLinks = [...MORE_LINKS.map(folderLink), screener.link, forYou.link, ...moduleLinks.rest];
	const moreItems = moreLinks.map(toItem);
	if (noPaletteKey && assistantToggle) {
		moreItems.push({
			id: "assistant",
			node: (
				<div data-nav-inset={minimal ? undefined : ""} className={minimal ? undefined : "ms-3"}>
					{assistantToggle}
				</div>
			),
		});
	}

	const isActiveHref = (href: string) => isActiveNavPath(pathname, href);
	// The strip leaves out what is not one of its few places; its "More" panel lists that.
	const strip = glass && minimal;
	// A folded section still lists the page you are on. The classic icon rail has no section headers, so it lists everything.
	const listAll = minimal && !strip;
	const showMore = listAll || (!minimal && moreOpen);
	const showFolders = listAll || (!minimal && foldersOpen);
	const openFolderId = pathname.startsWith("/folders/") ? (pathname.split("/")[2] ?? null) : null;
	const foldersUnread = Object.values(counts.customFolders).reduce((sum, count) => sum + (count.unread ?? 0), 0);
	const waiting = screener.waiting + forYou.waiting;

	// A folder just made is shown, not folded away.
	const showNewFolder = (folder: CustomFolder) => {
		addFolder(folder);
		if (!foldersOpen) toggleFolders();
	};

	const footer = navFooter(glass && !minimal, notices);
	const canManageFolders = (selectedMailbox?.permission ?? "full_access") === "full_access";
	const createFolder = folderTarget.mailboxId && <CreateFolderButton target={folderTarget} onCreated={showNewFolder} />;

	// For you and the Screener hide in either list: someone may have dragged them up.
	const offered = (ordered: string[]) => screener.visibleIds(forYou.visibleIds(ordered));
	const mainList = { id: "main", items: mainLinks.map(toItem) };
	const moreList = { id: "more", items: moreItems };
	const folderList = (all: boolean, slim: boolean) => (
		<NavFolders
			minimal={slim}
			allMailboxes={allMailboxes}
			folders={folders}
			counts={counts.customFolders}
			canManage={canManageFolders}
			onlyFolderId={all ? undefined : openFolderId}
		/>
	);

	return (
		<SidebarScaffold
			className={className}
			header={<NavHeader glass={glass} />}
			footer={footer.pinned}
			account={accountMenu}
		>
			<NavIntro minimal={minimal} glass={glass} compose={{ ...compose, label: t(compose.label) }} />
			<ReorderableList
				storageKey={navLayoutKey(glass)}
				enabled={!minimal}
				lists={[
					{ ...mainList, visibleIds: offered },
					{
						...moreList,
						// The fixed rows sit in the boundary between the two lists, so they are never dragged or folded away.
						before: (
							<NavPinned minimal={minimal} glass={glass} links={moduleLinks.pinned}>
								{!minimal && (
									<NavSectionHeader
										label={t("More")}
										open={moreOpen}
										onToggle={toggleMore}
										onDragPeek={peekMore}
										count={waiting}
									/>
								)}
							</NavPinned>
						),
						visibleIds: (ordered) => (showMore ? offered(ordered) : offered(ordered).filter(isActiveHref)),
					},
				]}
			/>
			{listAll && <hr className="mx-6 my-2 border-neutral-200/70" />}
			{!minimal && (
				<NavSectionHeader
					label={t("Folders")}
					open={foldersOpen}
					onToggle={toggleFolders}
					onDragPeek={peekFolders}
					count={foldersUnread}
				>
					{createFolder}
				</NavSectionHeader>
			)}
			{folderList(showFolders, minimal)}
			<NoFoldersYet open={foldersOpen} folders={folders} />
			{strip && (
				<RailMore waiting={waiting + foldersUnread}>
					<ReorderableList
						storageKey={navLayoutKey(glass)}
						enabled={false}
						lists={[
							{ ...mainList, hidden: true },
							{ ...moreList, visibleIds: offered },
						]}
					/>
					<NavSectionLabel label={t("Folders")}>{createFolder}</NavSectionLabel>
					{folderList(true, false)}
					<NavAfterFolders glass minimal={false} accountViews={accountViews} />
				</RailMore>
			)}
			<NavAfterFolders glass={glass} minimal={minimal} accountViews={accountViews} />
			{footer.menu}
		</SidebarScaffold>
	);
}

/** Says that a mailbox has no folders. The glass rail's "+" beside "Folders" says the same in less room. */
function NoFoldersYet({ open, folders }: { open: boolean; folders: CustomFolder[] }) {
	const t = useT();
	const { allMailboxes } = useSelectedMailbox();
	const { minimal } = useSidebar();
	const glass = useGlass();
	if (!open || allMailboxes || glass || minimal || folders.length > 0) return null;
	return (
		<div className="mx-6 rounded-lg border border-dashed border-neutral-200 px-3 py-3 text-xs text-neutral-500">
			{t("No folders yet")}
		</div>
	);
}

/** The user's own folders: the chosen mailbox's, or in All mailboxes each mailbox's under its name. */
function NavFolders({
	minimal,
	allMailboxes,
	folders,
	counts,
	canManage,
	onlyFolderId,
}: {
	minimal: boolean;
	allMailboxes: boolean;
	folders: CustomFolder[];
	counts: MessageCounts["customFolders"];
	canManage: boolean;
	/** While the section is folded: the open folder's id, or null for none. Absent lists every folder. */
	onlyFolderId: string | null | undefined;
}) {
	if (allMailboxes)
		return <AllMailboxesFolders customFolderCounts={counts} minimal={minimal} onlyFolderId={onlyFolderId} />;
	return (
		<ReorderableList
			storageKey="kite:nav:layout:folders"
			enabled={!minimal}
			lists={[
				{
					id: "folders",
					visibleIds: (ordered) => (onlyFolderId === undefined ? ordered : ordered.filter((id) => id === onlyFolderId)),
					items: folders.map((folder) => ({
						id: folder.id,
						node: <FolderNavItem folder={folder} unread={counts[folder.id]?.unread} canManage={canManage} />,
					})),
				},
			]}
		/>
	);
}
