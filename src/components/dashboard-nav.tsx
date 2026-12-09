"use client";

import type { ReactNode } from "react";
import { usePathname } from "next/navigation";
import { Archive, Clock, FileText, Inbox, Send, ShieldAlert, SquarePen, Star, Trash2 } from "lucide-react";
import { useSelectedMailbox } from "@/components/mailbox-provider";
import { useShortcuts } from "@/components/shortcuts";
import type { MessageFolder } from "@/hooks/types";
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
import { NavSectionHeader, useSectionOpen } from "./nav-section-header";
import { ReorderableList } from "./reorderable-list";
import { useAccountViews } from "./use-account-views";
import { SidebarScaffold } from "./sidebar-scaffold";
import { NavAfterFolders, NavHeader, NavIntro, NavPinned, navFooter, navLayoutKey } from "./dashboard-nav-sections";
import { useSidebar } from "./sidebar-state";
import { useGlass } from "./glass/use-glass-inbox";
import { useT } from "@/lib/i18n/use-t";
import { msg } from "@/lib/i18n/translator";
import { isActiveNavPath } from "./nav-path-utils";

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
	// A folded section still lists the page you are on. The icon rail has no section headers, so it lists everything.
	const showMore = minimal || moreOpen;
	const showFolders = minimal || foldersOpen;
	const openFolderId = pathname.startsWith("/folders/") ? (pathname.split("/")[2] ?? null) : null;
	const foldersUnread = Object.values(counts.customFolders).reduce((sum, count) => sum + (count.unread ?? 0), 0);

	// A folder just made is shown, not folded away.
	const showNewFolder = (folder: CustomFolder) => {
		addFolder(folder);
		if (!foldersOpen) toggleFolders();
	};

	const footer = navFooter(glass && !minimal, notices);

	return (
		<SidebarScaffold
			className={className}
			header={<NavHeader glass={glass} />}
			footer={footer.pinned}
			account={accountMenu}
		>
			<NavIntro minimal={minimal} compose={{ ...compose, label: t(compose.label) }} />
			<ReorderableList
				storageKey={navLayoutKey(glass)}
				enabled={!minimal}
				lists={[
					// For you and the Screener hide in either list: someone may have dragged them up.
					{
						id: "main",
						visibleIds: (ordered) => screener.visibleIds(forYou.visibleIds(ordered)),
						items: mainLinks.map(toItem),
					},
					{
						id: "more",
						// The fixed rows sit in the boundary between the two lists, so they are never dragged or folded away.
						before: (
							<NavPinned minimal={minimal} links={moduleLinks.pinned}>
								{!minimal && (
									<NavSectionHeader
										label={t("More")}
										open={moreOpen}
										onToggle={toggleMore}
										onDragPeek={peekMore}
										count={screener.waiting + forYou.waiting}
									/>
								)}
							</NavPinned>
						),
						visibleIds: (ordered) => {
							const offered = screener.visibleIds(forYou.visibleIds(ordered));
							return showMore ? offered : offered.filter(isActiveHref);
						},
						items: moreItems,
					},
				]}
			/>
			{minimal && <hr className="mx-6 my-2 border-neutral-200/70" />}
			{!minimal && (
				<NavSectionHeader
					label={t("Folders")}
					open={foldersOpen}
					onToggle={toggleFolders}
					onDragPeek={peekFolders}
					count={foldersUnread}
				>
					{folderTarget.mailboxId && <CreateFolderButton target={folderTarget} onCreated={showNewFolder} />}
				</NavSectionHeader>
			)}
			{allMailboxes ? (
				<AllMailboxesFolders
					customFolderCounts={counts.customFolders}
					minimal={minimal}
					onlyFolderId={showFolders ? undefined : openFolderId}
				/>
			) : (
				<ReorderableList
					storageKey="kite:nav:layout:folders"
					enabled={!minimal}
					lists={[
						{
							id: "folders",
							visibleIds: (ordered) => (showFolders ? ordered : ordered.filter((id) => id === openFolderId)),
							items: folders.map((folder) => ({
								id: folder.id,
								node: (
									<FolderNavItem
										folder={folder}
										unread={counts.customFolders[folder.id]?.unread}
										canManage={(selectedMailbox?.permission ?? "full_access") === "full_access"}
									/>
								),
							})),
						},
					]}
				/>
			)}
			{/* The glass rail has no placeholder box: the "+" beside "Folders" says the same in less room. */}
			{!allMailboxes && !glass && !minimal && foldersOpen && folders.length === 0 && (
				<div className="mx-6 rounded-lg border border-dashed border-neutral-200 px-3 py-3 text-xs text-neutral-500">
					{t("No folders yet")}
				</div>
			)}
			<NavAfterFolders glass={glass} minimal={minimal} accountViews={accountViews} />
			{footer.menu}
		</SidebarScaffold>
	);
}
