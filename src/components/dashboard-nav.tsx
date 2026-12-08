"use client";

import type { FormEvent, ReactNode } from "react";
import { useEffect, useState } from "react";
import { usePathname } from "next/navigation";
import { Archive, Clock, FileText, Inbox, Plus, Send, ShieldAlert, SquarePen, Star, Trash2 } from "lucide-react";
import { useSelectedMailbox } from "@/components/mailbox-provider";
import { Button } from "@/components/ui/button";
import {
	Dialog,
	DialogContent,
	DialogDescription,
	DialogHeader,
	DialogTitle,
	DialogTrigger,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { useMessageCounts } from "@/hooks/use-message-counts";
import { useForYouNav } from "./for-you-nav";
import { useScreenerNav } from "./screener/screener-nav";
import { useModuleSidebarLinks } from "./modules/module-sidebar-links";
import { authFetch } from "@/lib/auth/client";
import { DEFAULT_FOLDER_COLOR, FOLDER_COLOR_OPTIONS } from "@/lib/folders/colors";
import type { FolderColor } from "@/lib/folders/types";
import { NavItem } from "./components-nav";
import { FolderNavItem } from "./folders/folder-nav-item";
import { ABOVE_SHEET } from "./folders/folder-dialogs";
import type { NavLink } from "./components-nav-types";
import type { CustomFolder } from "./dashboard-nav-types";
import { folderSectionState, getFolderNavCount, moveMessagesToSystemFolder } from "./dashboard-nav-utils";
import { AllMailboxesFolders, FolderMailboxField } from "./all-mailboxes-folders";
import { useAllMailboxesNav } from "./use-all-mailboxes-nav";
import { FOLDERS_CHANGED_EVENT } from "./messages/use-mailbox-folders";
import { NavSectionHeader, useSectionOpen } from "./nav-section-header";
import { ReorderableList } from "./reorderable-list";
import { useStoredState } from "@/hooks/use-stored-state";
import { useKeyChanged } from "@/hooks/use-synced-state";
import { useAccountViews } from "./use-account-views";
import { SidebarScaffold } from "./sidebar-scaffold";
import { NavAfterFolders, NavAfterLinks, NavHeader, NavIntro, navFooter, navLayoutKey } from "./dashboard-nav-sections";
import { useSidebar } from "./sidebar-state";
import { useGlassInbox } from "./glass/use-glass-inbox";
import { useT } from "@/lib/i18n/use-t";
import { msg } from "@/lib/i18n/translator";

const links = [
	{ href: "/compose", label: msg("New email"), icon: SquarePen, primary: true },
	{ href: "/inbox", label: msg("Inbox"), icon: Inbox, preloadMessages: true },
	{ href: "/starred", label: msg("Starred"), icon: Star, preloadMessages: true },
	{ href: "/snoozed", label: msg("Snoozed"), icon: Clock, preloadMessages: true },
	{ href: "/sent", label: msg("Sent"), icon: Send, preloadMessages: true },
	{ href: "/drafts", label: msg("Drafts"), icon: FileText, preloadMessages: true },
	{
		href: "/archived",
		label: msg("Archived"),
		icon: Archive,
		preloadMessages: true,
	},
	{ href: "/spam", label: msg("Spam"), icon: ShieldAlert, preloadMessages: true },
	{ href: "/trash", label: msg("Trash"), icon: Trash2, preloadMessages: true },
];

// Archived, Spam and Trash sit in the folding "Management" section.
const MORE_LINK_HREFS = ["/archived", "/spam", "/trash"];
const MAX_VISIBLE_FOLDERS = 3;
const MORE_OPEN_KEY = "kite:nav:more-open";
const FOLDERS_OPEN_KEY = "kite:nav:folders-open";

function NavToggle({
	expanded,
	onClick,
	collapsedLabel = "More...",
	expandedLabel = "Show less...",
}: {
	expanded: boolean;
	onClick: () => void;
	collapsedLabel?: string;
	expandedLabel?: string;
}) {
	return (
		<button
			type="button"
			onClick={onClick}
			aria-expanded={expanded}
			className="ms-3 flex h-9 w-[calc(100%-0.75rem)] items-center rounded-lg ps-10 text-start text-sm text-neutral-500 transition-colors hover:bg-neutral-200/60 hover:text-neutral-800 max-md:min-h-11 max-md:text-base"
		>
			{expanded ? expandedLabel : collapsedLabel}
		</button>
	);
}

export function DashboardNav({
	className,
	assistantToggle,
	accountMenu,
	notices,
}: {
	className?: string;
	assistantToggle?: ReactNode;
	accountMenu?: ReactNode;
	/** Operational and setup notices, shown above Settings on wider screens. */
	notices?: ReactNode;
}) {
	const t = useT();
	const { minimal } = useSidebar();
	// The glass design's rail has its own order (`dashboard-nav-sections.tsx`).
	const glass = useGlassInbox();
	const pathname = usePathname();
	const [moreOpen, setMoreOpen] = useStoredState(MORE_OPEN_KEY, false);
	const [foldersOpen, setFoldersOpen] = useStoredState(FOLDERS_OPEN_KEY, false);
	const [foldersSectionOpen, toggleFoldersSection] = useSectionOpen("kite:nav:folders-section-open");
	const { selectedMailbox, isLoading, allMailboxes, mailboxScope } = useSelectedMailbox();
	const { counts } = useMessageCounts(mailboxScope, !isLoading);
	const forYou = useForYouNav();
	const { screenerMailbox, folderTarget } = useAllMailboxesNav();
	const screener = useScreenerNav(screenerMailbox, counts.folders);
	const folderMailboxId = folderTarget.mailboxId;
	const accountViews = useAccountViews();
	const moduleLinks = useModuleSidebarLinks();
	const [folders, setFolders] = useState<CustomFolder[]>([]);
	const [newFolderName, setNewFolderName] = useState("");
	const [newFolderColor, setNewFolderColor] = useState<FolderColor>(DEFAULT_FOLDER_COLOR);
	// Only a swatch the person clicked is sent: the server stores a folder without a colour as "not picked".
	const [folderColorPicked, setFolderColorPicked] = useState(false);
	const [addingFolder, setAddingFolder] = useState(false);
	const [folderDialogOpen, setFolderDialogOpen] = useState(false);
	const linksWithCounts: NavLink[] = links.map((entry): NavLink => {
		const link = { ...entry, label: t(entry.label) };
		if (link.href === "/inbox") {
			// An account's view is the Inbox too; only the view's own row is highlighted then.
			return {
				...link,
				count: getFolderNavCount("inbox", counts.folders),
				...(accountViews.active ? { active: false } : {}),
			};
		}
		if (link.href === "/starred") {
			return { ...link, count: getFolderNavCount("starred", counts.folders) };
		}
		if (link.href === "/snoozed") {
			return { ...link, count: getFolderNavCount("snoozed", counts.folders) };
		}
		if (link.href === "/sent") {
			return { ...link, count: getFolderNavCount("sent", counts.folders) };
		}
		if (link.href === "/drafts") {
			return { ...link, count: getFolderNavCount("drafts", counts.folders) };
		}
		if (link.href === "/archived") {
			return {
				...link,
				count: getFolderNavCount("archived", counts.folders),
				onMessageDrop: (messageIds: string[]) => void moveMessagesToSystemFolder(messageIds, "archive"),
			};
		}
		if (link.href === "/spam") {
			return {
				...link,
				count: getFolderNavCount("spam", counts.folders),
				onMessageDrop: (messageIds: string[]) => void moveMessagesToSystemFolder(messageIds, "spam"),
			};
		}
		if (link.href === "/trash") {
			return {
				...link,
				count: getFolderNavCount("trash", counts.folders),
				onMessageDrop: (messageIds: string[]) => void moveMessagesToSystemFolder(messageIds, "trash"),
			};
		}
		return link;
	});

	function toggleMore() {
		setMoreOpen(!moreOpen);
	}

	function toggleFolders() {
		setFoldersOpen(!foldersOpen);
	}

	const isActiveHref = (href: string) => pathname === href || pathname.startsWith(`${href}/`);
	const composeLink = linksWithCounts.find((link) => link.href === "/compose");
	const mailLinks = forYou.withLink(
		screener.withLink(
			linksWithCounts.filter((link) => link.href !== "/compose" && !MORE_LINK_HREFS.includes(link.href!)),
		),
	);
	const mainLinks = glass ? mailLinks : moduleLinks.after(mailLinks);
	const moreLinks = linksWithCounts.filter((link) => MORE_LINK_HREFS.includes(link.href!));
	// The icon rail has no room for text toggles. When collapsed, the page you are on stays listed on its own.
	// The glass rail lists every folder, with nothing to fold.
	const showAllMoreLinks = glass || minimal || moreOpen;
	const foldersOverflow = !minimal && folders.length > MAX_VISIBLE_FOLDERS;
	const folderSection = folderSectionState({
		allMailboxes,
		minimal,
		open: foldersSectionOpen,
		count: folders.length,
		overflow: foldersOverflow,
	});

	const selectedMailboxId = selectedMailbox?.id ?? null;
	if (useKeyChanged(selectedMailboxId) && !selectedMailboxId) setFolders([]);

	useEffect(() => {
		if (!selectedMailbox?.id) return;

		let cancelled = false;
		// Only the newest request may set the list, so a slow earlier reload cannot bring back a removed folder.
		let latest = 0;
		const params = new URLSearchParams({ mailboxId: selectedMailbox.id });
		const load = () => {
			const request = ++latest;
			const current = () => !cancelled && request === latest;
			return authFetch(`/api/folders?${params.toString()}`)
				.then((response) => response.json() as Promise<{ folders?: CustomFolder[] }>)
				.then((data) => {
					if (current()) setFolders(data.folders ?? []);
				})
				.catch(() => {
					if (current()) setFolders([]);
				});
		};
		void load();

		// Folders created or removed outside this component (the assistant's chat actions) ask for a reload.
		const onFoldersChanged = () => void load();
		window.addEventListener("kite:folders-changed", onFoldersChanged);
		return () => {
			cancelled = true;
			window.removeEventListener("kite:folders-changed", onFoldersChanged);
		};
		// Leaving All mailboxes reloads them, as a folder may have been created elsewhere meanwhile.
	}, [selectedMailbox?.id, allMailboxes]);

	async function createFolder(event: FormEvent<HTMLFormElement>) {
		event.preventDefault();
		if (!folderMailboxId || !newFolderName.trim()) return;

		setAddingFolder(true);
		try {
			const response = await authFetch("/api/folders", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({
					mailboxId: folderMailboxId,
					name: newFolderName,
					...(folderColorPicked ? { color: newFolderColor } : {}),
				}),
			});
			if (!response.ok) return;
			const folder = (await response.json()) as CustomFolder;
			setFolders((items) => [...items, folder].sort((a, b) => a.name.localeCompare(b.name)));
			window.dispatchEvent(new Event(FOLDERS_CHANGED_EVENT));
			setNewFolderName("");
			setNewFolderColor(DEFAULT_FOLDER_COLOR);
			setFolderColorPicked(false);
			setFolderDialogOpen(false);
		} finally {
			setAddingFolder(false);
		}
	}

	const sections = { glass, minimal, accountViews };
	const footer = navFooter(glass && !minimal, assistantToggle, notices);

	return (
		<SidebarScaffold
			className={className}
			header={<NavHeader glass={glass} />}
			footer={footer.pinned}
			account={accountMenu}
		>
			<NavIntro {...sections} compose={composeLink} />
			<ReorderableList
				storageKey={navLayoutKey(glass)}
				enabled={!minimal}
				lists={[
					{
						id: "main",
						visibleIds: (ordered) => screener.visibleIds(forYou.visibleIds(ordered)),
						items: mainLinks.map((link) => ({ id: link.href!, node: <NavItem link={link} /> })),
					},
					{
						id: "more",
						before:
							minimal || glass ? undefined : (
								<NavSectionHeader label={t("Management")} open={moreOpen} onToggle={toggleMore} />
							),
						visibleIds: (ordered) =>
							forYou.visibleIds(showAllMoreLinks ? ordered : ordered.filter((id) => isActiveHref(id))),
						items: moreLinks.map((link) => ({ id: link.href!, node: <NavItem link={link} /> })),
					},
				]}
			/>
			<NavAfterLinks {...sections} />
			{minimal && <hr className="mx-6 my-2 border-neutral-200/70" />}
			{!minimal && (
				<NavSectionHeader label={t("Folders")} open={foldersSectionOpen} onToggle={toggleFoldersSection}>
					{folderMailboxId && (
						<Dialog
							open={folderDialogOpen}
							onOpenChange={(open) => {
								setFolderDialogOpen(open);
								if (open) return;
								// A swatch clicked and then abandoned is not a pick for the next folder.
								setNewFolderColor(DEFAULT_FOLDER_COLOR);
								setFolderColorPicked(false);
							}}
						>
							<DialogTrigger asChild>
								<button
									type="button"
									className="flex h-7 w-7 items-center justify-center rounded-lg text-neutral-500 hover:bg-blue-50 hover:text-blue-700"
									aria-label={t("Create folder")}
								>
									<Plus className="h-4 w-4" />
								</button>
							</DialogTrigger>
							<DialogContent overlayClassName={ABOVE_SHEET} className={ABOVE_SHEET}>
								<DialogHeader>
									<DialogTitle>{t("Create folder")}</DialogTitle>
									<DialogDescription>{folderTarget.description}</DialogDescription>
								</DialogHeader>
								<form onSubmit={createFolder} className="space-y-4">
									<FolderMailboxField target={folderTarget} />
									<div className="space-y-2">
										<Label htmlFor="folderName">{t("Folder name")}</Label>
										<Input
											id="folderName"
											value={newFolderName}
											onChange={(event) => setNewFolderName(event.target.value)}
											placeholder={t("Receipts")}
											autoFocus
										/>
									</div>
									<div className="space-y-2">
										<Label>{t("Color")}</Label>
										<div className="flex flex-wrap gap-2" role="radiogroup" aria-label={t("Folder color")}>
											{FOLDER_COLOR_OPTIONS.map((option) => (
												<button
													key={option.value}
													type="button"
													role="radio"
													aria-checked={newFolderColor === option.value}
													aria-label={option.label}
													title={option.label}
													onClick={() => {
														setNewFolderColor(option.value);
														setFolderColorPicked(true);
													}}
													className={`h-8 w-8 rounded-full border-2 transition-transform hover:scale-110 ${
														newFolderColor === option.value
															? "border-neutral-900 ring-2 ring-neutral-300 ring-offset-2"
															: "border-transparent"
													}`}
													style={{ backgroundColor: option.value }}
												/>
											))}
										</div>
									</div>
									<Button type="submit" disabled={addingFolder || !newFolderName.trim()}>
										{addingFolder ? t("Creating...") : t("Create folder")}
									</Button>
								</form>
							</DialogContent>
						</Dialog>
					)}
				</NavSectionHeader>
			)}
			{folderSection.groups && <AllMailboxesFolders customFolderCounts={counts.customFolders} minimal={minimal} />}
			{/* The glass rail has no placeholder box: the "+" beside "Folders" says the same in less room. */}
			{folderSection.empty && !glass && (
				<div className="mx-6 rounded-lg border border-dashed border-neutral-200 px-3 py-3 text-xs text-neutral-500">
					{t("No folders yet")}
				</div>
			)}
			{folderSection.list && (
				<ReorderableList
					storageKey="kite:nav:layout:folders"
					enabled={!minimal}
					lists={[
						{
							id: "folders",
							visibleIds: (ordered) => {
								if (!foldersOverflow || foldersOpen) return ordered;
								const first = ordered.slice(0, MAX_VISIBLE_FOLDERS);
								const active = ordered.slice(MAX_VISIBLE_FOLDERS).find((id) => isActiveHref(`/folders/${id}`));
								return active ? [...first, active] : first;
							},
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
			{folderSection.toggle && <NavToggle expanded={foldersOpen} onClick={toggleFolders} />}
			<NavAfterFolders {...sections} moduleLinks={moduleLinks.links} />
			{footer.menu}
		</SidebarScaffold>
	);
}
