"use client";

import { useBranding } from "@/components/branding-provider";
import { CollapseButton } from "@/components/sidebar-accounts";
import { useSidebar } from "@/components/sidebar-state";
import { cn } from "@/lib/utils";

/** The top of the smoked rail: the app's mark and name, and the collapse button where the list header has none. */
export function RailHeader() {
	const { appName, iconUrl } = useBranding();
	const { minimal, mobile } = useSidebar();
	if (minimal) {
		return (
			<div className="mb-3 flex flex-col items-center">
				<CollapseButton />
			</div>
		);
	}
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
