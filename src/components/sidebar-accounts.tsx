"use client";

import { PanelLeft } from "lucide-react";
import { cn } from "@/lib/utils";
import { SidebarMailboxSwitcher } from "./sidebar-mailbox-switcher";
import { useSidebar } from "./sidebar-state";
import { RAIL_ICON_SIZE, RAIL_ITEM_CLASS, RAIL_TOOLTIP_CLASS } from "./sidebar-rail-utils";
import { Tooltip } from "./ui/tooltip";
import { useT } from "@/lib/i18n/use-t";

export function CollapseButton() {
	const t = useT();
	const { minimal, toggle, mobile, toggleInListHeader } = useSidebar();
	// On phones the sidebar is a sheet with its own close button; a message list header carries the toggle itself
	// while the sidebar is expanded (the icon rail always keeps its own Expand button).
	if (mobile || (toggleInListHeader && !minimal)) return null;
	const label = minimal ? t("Expand menu") : t("Collapse menu");
	return (
		<Tooltip label={label} placement="right" className={minimal ? RAIL_TOOLTIP_CLASS : undefined}>
			<button
				type="button"
				onClick={toggle}
				aria-label={label}
				className={cn(
					"flex shrink-0 items-center justify-center text-neutral-500 hover:bg-neutral-200/60 hover:text-neutral-900",
					minimal ? RAIL_ITEM_CLASS : "h-8 w-8 rounded-lg",
				)}
			>
				<PanelLeft size={minimal ? RAIL_ICON_SIZE : 16} className="rtl:-scale-x-100" />
			</button>
		</Tooltip>
	);
}

/**
 * The top of the mail sidebar: the one mailbox switcher and the collapse button (unless the page's list header has
 * it). The account menu sits at the bottom of the sidebar. In the icon rail only the collapse button stays.
 */
export function SidebarAccounts() {
	const { minimal, mobile } = useSidebar();
	if (minimal) {
		return (
			<div className="mb-3 flex flex-col items-center">
				<CollapseButton />
			</div>
		);
	}
	return (
		// As an overlay the sidebar has the sheet's close button over its end corner.
		<div className={cn("mb-3 flex min-h-12 items-center gap-1 px-2", mobile && "pe-10")}>
			<div className="min-w-0 flex-1">
				<SidebarMailboxSwitcher />
			</div>
			<CollapseButton />
		</div>
	);
}
