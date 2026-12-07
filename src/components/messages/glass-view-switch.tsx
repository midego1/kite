"use client";

import { Columns3, Rows3 } from "lucide-react";
import { Tooltip } from "@/components/ui/tooltip";
import { useT } from "@/lib/i18n/use-t";

/** List or side by side. Side by side is not built yet, so its button says so and does nothing. */
export function GlassViewSwitch() {
	const t = useT();
	return (
		<div role="group" aria-label={t("View")} className="glass-views">
			<button type="button" className="glass-view" aria-pressed="true">
				<Rows3 aria-hidden="true" />
				<span className="glass-view-label">{t("List")}</span>
			</button>
			<Tooltip label={t("Side by side is coming soon")}>
				<button type="button" className="glass-view" aria-pressed="false" aria-disabled="true">
					<Columns3 aria-hidden="true" />
					<span className="glass-view-label">{t("Side by side")}</span>
				</button>
			</Tooltip>
		</div>
	);
}
