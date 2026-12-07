"use client";

import { DrawerMenuButton } from "@/components/glass/drawer-menu-button";
import { useViewHref } from "@/components/mail-search/use-view-href";
import { useSidebar } from "@/components/sidebar-state";
import { ArrowLeft, PanelLeftClose, PanelLeftOpen, PanelTopClose, PanelTopOpen } from "lucide-react";
import { Tooltip } from "@/components/ui/tooltip";
import { useMessageListVisibility } from "./message-list-visibility";
import { useOpenMessageHref } from "./client-message-open";
import { useT } from "@/lib/i18n/use-t";

export function MessageReadingHeaderButton() {
	const t = useT();
	const openHref = useOpenMessageHref();
	const viewHref = useViewHref();
	const { drawer } = useSidebar();
	const { visible, toggle, singleColumn, stacked, backHref, backLabel } = useMessageListVisibility();
	const label = singleColumn
		? t("Back to {backLabel}", { backLabel })
		: visible
			? t("Hide email list")
			: t("Show email list");
	const PanelIcon = stacked ? (visible ? PanelTopClose : PanelTopOpen) : visible ? PanelLeftClose : PanelLeftOpen;

	function handleClick() {
		if (singleColumn) openHref(viewHref(backHref));
		else toggle();
	}

	const button = (
		<Tooltip label={label} className="inline-flex">
			<button
				type="button"
				className="relative z-10 shrink-0 rounded-full p-2 text-neutral-600 duration-200 hover:bg-neutral-100 hover:text-neutral-900 pointer-coarse:p-[13px]"
				onClick={handleClick}
				aria-label={label}
				aria-pressed={singleColumn ? undefined : visible}
			>
				{singleColumn ? <ArrowLeft size={18} className="rtl:-scale-x-100" /> : <PanelIcon size={18} />}
			</button>
		</Tooltip>
	);
	// With the list off screen, so is its header's menu button: the reader offers the drawer itself.
	return drawer && !visible ? (
		<>
			<DrawerMenuButton />
			{button}
		</>
	) : (
		button
	);
}
