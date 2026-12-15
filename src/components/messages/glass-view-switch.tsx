"use client";

import { GlassSegmented } from "@/components/glass/kit/glass-segmented";
import { Tooltip } from "@/components/ui/tooltip";
import { useT } from "@/lib/i18n/use-t";
import type { MessageFolderName } from "./types";
import { useSideBySide } from "./use-side-by-side";

/** List or Side by side (one lane per mailbox); v does the same. A user folder, which is one mailbox's, is a list. */
export function GlassViewSwitch({ config }: { config: MessageFolderName }) {
	const t = useT();
	const { available, active, choose } = useSideBySide(config);
	return (
		<GlassSegmented
			label={t("View")}
			value={active ? "lanes" : "list"}
			onChange={choose}
			options={[
				{ value: "list", label: t("List"), icon: "list" },
				{
					value: "lanes",
					label: t("Side by side"),
					icon: "lanes",
					disabled: !available,
					wrap: available
						? undefined
						: (button) => (
								<Tooltip key="lanes" label={t("A folder belongs to one mailbox, so it is a list")}>
									{button}
								</Tooltip>
							),
				},
			]}
		/>
	);
}
