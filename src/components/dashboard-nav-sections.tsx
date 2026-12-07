// The parts of the mail menu that differ between the classic sidebar and the glass design's rail. The classic order is
// mailbox switcher, New email, "Core" links, connected accounts, folders; the rail's is New email, links, mailboxes,
// then what is quieter (folders, module links, connected accounts).

import type { ReactNode } from "react";
import { useT } from "@/lib/i18n/use-t";
import { NavItem } from "./components-nav";
import type { NavLink } from "./components-nav-types";
import type { DashboardNavSectionProps } from "./dashboard-nav-types";
import { RailHeader } from "./glass/rail-header";
import { RailMailboxList } from "./glass/rail-mailbox-list";
import { NavSectionLabel } from "./nav-section-header";
import { ReorderableList } from "./reorderable-list";
import { SidebarAccountViews } from "./sidebar-account-views";
import { SidebarAccounts } from "./sidebar-accounts";
import { SidebarFooter } from "./sidebar-footer";
import { SidebarMailboxSwitcher } from "./sidebar-mailbox-switcher";

export function NavHeader({ glass }: { glass: boolean }) {
	return glass ? <RailHeader /> : <SidebarAccounts />;
}

/**
 * Where Settings, Support and the rest go. The classic sidebar pins them under the menu. The expanded rail scrolls
 * them with the menu (at the bottom while there is room), so a short window still shows the mailboxes, and pins only
 * the notices.
 */
export function navFooter(rail: boolean, extra: ReactNode, notices: ReactNode) {
	if (!rail) return { menu: null, pinned: <SidebarFooter extra={extra} notices={notices} /> };
	return {
		menu: (
			<div className="ms-3 mt-auto">
				<SidebarFooter extra={extra} />
			</div>
		),
		pinned: notices,
	};
}

/**
 * The saved order of the main links. The rail keeps its own: it lists the module links apart, so a drag there would
 * write the classic order back without their places.
 */
export const navLayoutKey = (glass: boolean) => (glass ? "kite:nav:layout:rail" : "kite:nav:layout");

/** What comes before the folder links. */
export function NavIntro({ glass, minimal, compose }: DashboardNavSectionProps & { compose: NavLink | undefined }) {
	const t = useT();
	return (
		<>
			{!glass && <SidebarMailboxSwitcher />}
			{compose && <NavItem link={compose} />}
			{minimal && <hr className="mx-6 my-2 border-neutral-200/70" />}
			{!minimal && !glass && <NavSectionLabel label={t("Core")} />}
		</>
	);
}

/** What comes between the folder links and the user folders. */
export function NavAfterLinks({ glass, minimal, accountViews }: DashboardNavSectionProps) {
	if (minimal) return null;
	if (glass) return <RailMailboxList />;
	return <SidebarAccountViews entries={accountViews.entries} active={accountViews.active} />;
}

/** The rail's quieter sections under the user folders; the classic sidebar has these higher up. */
export function NavAfterFolders({
	glass,
	minimal,
	accountViews,
	moduleLinks,
}: DashboardNavSectionProps & { moduleLinks: NavLink[] }) {
	if (!glass) return null;
	return (
		<>
			{moduleLinks.length > 0 && (
				<div className="mt-3 flex flex-col gap-px">
					<ReorderableList
						storageKey="kite:nav:layout:modules"
						enabled={!minimal}
						lists={[
							{
								id: "modules",
								items: moduleLinks.map((link) => ({ id: link.href!, node: <NavItem link={link} /> })),
							},
						]}
					/>
				</div>
			)}
			{!minimal && <SidebarAccountViews entries={accountViews.entries} active={accountViews.active} />}
		</>
	);
}
