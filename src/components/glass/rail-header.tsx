"use client";

import { PanelLeft } from "lucide-react";
import { useBranding } from "@/components/branding-provider";
import { CollapseButton } from "@/components/sidebar-accounts";
import { RAIL_STRIP_ICON_SIZE, RAIL_TOOLTIP_CLASS } from "@/components/sidebar-rail-utils";
import { useSidebar } from "@/components/sidebar-state";
import { Tooltip } from "@/components/ui/tooltip";
import { useT } from "@/lib/i18n/use-t";
import { cn } from "@/lib/utils";

/** The strip's top: the app's mark, which widens the menu and says so with its icon when pointed at or focused. */
function StripMark() {
	const t = useT();
	const { iconUrl } = useBranding();
	const { toggle } = useSidebar();
	return (
		<Tooltip label={t("Expand menu")} placement="right" className={RAIL_TOOLTIP_CLASS}>
			<button type="button" onClick={toggle} aria-label={t("Expand menu")} className="rail-strip-mark">
				<img src={iconUrl} alt="" className="glass-brand-mark" />
				<PanelLeft aria-hidden="true" size={RAIL_STRIP_ICON_SIZE} className="rtl:-scale-x-100" />
			</button>
		</Tooltip>
	);
}

/** The top of the smoked rail: the app's mark and name, and the collapse button where the list header has none. */
export function RailHeader() {
	const { appName, iconUrl } = useBranding();
	const { minimal, mobile } = useSidebar();
	if (minimal) return <StripMark />;
	return (
		// As an overlay the rail has the sheet's close button over its end corner.
		<div className={cn("glass-brand", mobile && "pe-10")}>
			<img src={iconUrl} alt="" className="glass-brand-mark" />
			<span className="glass-brand-name">{appName}</span>
			<span className="glass-brand-toggle">
				<CollapseButton />
			</span>
		</div>
	);
}
