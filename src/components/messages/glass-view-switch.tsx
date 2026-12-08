"use client";

import { GlassSegmented } from "@/components/glass/kit/glass-segmented";
import { Tooltip } from "@/components/ui/tooltip";
import { useT } from "@/lib/i18n/use-t";

/** List or side by side. Side by side is not built yet, so its button says so and does nothing. */
export function GlassViewSwitch() {
	const t = useT();
	return (
		<GlassSegmented
			label={t("View")}
			value="list"
			options={[
				{ value: "list", label: t("List"), icon: "list" },
				{
					value: "lanes",
					label: t("Side by side"),
					icon: "lanes",
					disabled: true,
					wrap: (button) => (
						<Tooltip key="lanes" label={t("Side by side is coming soon")}>
							{button}
						</Tooltip>
					),
				},
			]}
		/>
	);
}
