"use client";

import Link from "next/link";
import type { ReactNode } from "react";
import { Settings } from "lucide-react";
import { useGlass } from "./glass/use-glass-inbox";
import { useSidebar } from "./sidebar-state";
import {
	RAIL_ICON_SIZE,
	RAIL_ITEM_CLASS,
	RAIL_STRIP_ICON_SIZE,
	RAIL_STRIP_ITEM_CLASS,
	RAIL_TOOLTIP_CLASS,
} from "./sidebar-rail-utils";
import { Tooltip } from "./ui/tooltip";
import { useT } from "@/lib/i18n/use-t";
import { cn } from "@/lib/utils";

/**
 * Settings, the one item under the menu (the account menu is below it), after the notices. Support, the shortcuts, the
 * release notes and the source code are on Settings → Help & about.
 */
export function SidebarFooter({ notices }: { notices?: ReactNode }) {
	const t = useT();
	const { minimal } = useSidebar();
	const strip = useGlass() && minimal;
	const settings = (
		<Link
			href="/settings/account"
			prefetch={false}
			data-nav-item=""
			aria-label={minimal ? t("Settings") : undefined}
			className={cn(
				"flex items-center rounded-lg text-sm text-neutral-700 transition-colors hover:bg-neutral-200/60 hover:text-neutral-900",
				strip ? RAIL_STRIP_ITEM_CLASS : minimal ? RAIL_ITEM_CLASS : "h-9 gap-3 px-3 max-md:min-h-11 max-md:text-base",
			)}
		>
			<Settings size={strip ? RAIL_STRIP_ICON_SIZE : minimal ? RAIL_ICON_SIZE : 16} />
			{strip ? <span className="rail-strip-label">{t("Settings")}</span> : !minimal && t("Settings")}
		</Link>
	);

	if (minimal)
		return (
			<div data-rail-ink="" className="flex flex-col items-center gap-px pt-2">
				{strip ? (
					settings
				) : (
					<Tooltip label={t("Settings")} placement="right" className={RAIL_TOOLTIP_CLASS}>
						{settings}
					</Tooltip>
				)}
			</div>
		);

	return (
		<div className="flex flex-col gap-px pt-2">
			{notices}
			{/* The rail's own item; the notices above keep the theme's colours (`glass.css`). */}
			<div data-rail-ink="" className="flex flex-col gap-px">
				{settings}
			</div>
		</div>
	);
}
