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
		<div className={cn("mb-3 flex h-10 items-center gap-2.5 ps-2", mobile && "pe-10")}>
			<img src={iconUrl} alt="" className="h-7 w-7 shrink-0 rounded-md object-contain" />
			<span className="min-w-0 flex-1 truncate text-base font-bold">{appName}</span>
			<CollapseButton />
		</div>
	);
}
