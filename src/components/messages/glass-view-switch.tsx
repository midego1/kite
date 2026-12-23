"use client";

import type { ReactElement } from "react";
import { GlassSegmented } from "@/components/glass/kit/glass-segmented";
import { Tooltip } from "@/components/ui/tooltip";
import { useT } from "@/lib/i18n/use-t";
import type { MessageFolderName } from "./types";
import { useSideBySide } from "./use-side-by-side";

/**
 * List or Side by side (one lane per mailbox), as two icons; v does the same, and so does the list's menu, where a
 * narrow list has no room for them. A user folder, which is one mailbox's, is a list.
 */
export function GlassViewSwitch({ config }: { config: MessageFolderName }) {
	const t = useT();
	const { available, active, choose } = useSideBySide(config);
	const tip = (value: string, label: string) =>
		function withTooltip(button: ReactElement) {
			return (
				<Tooltip key={value} label={label}>
					{button}
				</Tooltip>
			);
		};
	return (
		<GlassSegmented
			label={t("View")}
			iconOnly
			className="glass-view-switch"
			value={active ? "lanes" : "list"}
			onChange={choose}
			options={[
				{ value: "list", label: t("List"), icon: "list", wrap: tip("list", t("List")) },
				{
					value: "lanes",
					label: t("Side by side"),
					icon: "lanes",
					disabled: !available,
					wrap: tip("lanes", available ? t("Side by side") : t("A folder belongs to one mailbox, so it is a list")),
				},
			]}
		/>
	);
}
