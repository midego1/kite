// The parts of the mail menu that differ between the classic sidebar and the glass design's rail. Both list New email,
// the folders, "More" and the user folders; the classic sidebar switches mailboxes at its top, while the rail lists
// them under the folders.

import type { ReactNode } from "react";
import { usePathname } from "next/navigation";
import { cn, isActiveNavPath } from "@/lib/utils";
import { NavItem } from "./components-nav";
import type { NavLink } from "./components-nav-types";
import type { DashboardNavSectionProps } from "./dashboard-nav-types";
import { RailHeader } from "./glass/rail-header";
import { RailMailboxList } from "./glass/rail-mailbox-list";
import { SidebarAccountViews } from "./sidebar-account-views";
import { SidebarAccounts } from "./sidebar-accounts";
import { SidebarFooter } from "./sidebar-footer";

export function NavHeader({ glass }: { glass: boolean }) {
	return glass ? <RailHeader /> : <SidebarAccounts />;
}

/**
 * Where Settings goes. The classic sidebar pins it under the menu. The expanded rail scrolls it with the menu (at the
 * bottom while there is room), so a short window still shows the mailboxes, and pins only the notices.
 */
export function navFooter(rail: boolean, notices: ReactNode) {
	if (!rail) return { menu: null, pinned: <SidebarFooter notices={notices} /> };
	return {
		menu: (
			<div data-nav-inset="" className="ms-3 mt-auto">
				<SidebarFooter />
			</div>
		),
		pinned: notices,
	};
}

/** The saved order of the main and "More" links. The rail and the classic sidebar each keep their own. */
export const navLayoutKey = (glass: boolean) => (glass ? "kite:nav:layout:rail:2" : "kite:nav:layout:2");

/** What comes before the folder links. The strip needs no rule under its one bright button. */
export function NavIntro({
	minimal,
	glass,
	compose,
}: {
	minimal: boolean;
	glass: boolean;
	compose: NavLink | undefined;
}) {
	return (
		<>
			{compose && <NavItem link={compose} />}
			{minimal && !glass && <hr className="mx-6 my-2 border-neutral-200/70" />}
		</>
	);
}

/**
 * The module pages that are always listed (Calendar, Drive), a group of their own between the mail folders and what
 * follows them (`children`, the "More" heading). The icon rail has no heading, so rules set the group apart there; in
 * the strip one before it is enough, as its own More follows.
 */
export function NavPinned({
	minimal,
	glass,
	links,
	children,
}: {
	minimal: boolean;
	glass: boolean;
	links: NavLink[];
	children: ReactNode;
}) {
	const pathname = usePathname();
	if (links.length === 0) return <>{children}</>;
	const rule = minimal && <hr className="mx-6 my-2 border-neutral-200/70" />;
	return (
		<>
			{/* A short window gives up the gap before the group, so the glass rail still shows its mailboxes. */}
			<div className={cn("flex flex-col gap-px", !minimal && "[@media(min-height:46rem)]:mt-3")}>
				{rule}
				{links.map((link) => (
					// Saying it is active also gives it `aria-current` in the classic design.
					<NavItem
						key={link.href}
						link={{
							...link,
							active: [link.href, ...(link.currentOn ?? [])].some((href) => !!href && isActiveNavPath(pathname, href)),
						}}
					/>
				))}
				{!glass && rule}
			</div>
			{children}
		</>
	);
}

/** What comes after the user folders: the rail's mailboxes and the connected accounts. */
export function NavAfterFolders({ glass, minimal, accountViews }: DashboardNavSectionProps) {
	if (minimal) return null;
	return (
		<>
			{glass && <RailMailboxList />}
			<SidebarAccountViews entries={accountViews.entries} active={accountViews.active} />
		</>
	);
}
