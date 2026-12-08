"use client";

import clsx from "clsx";
import { Sparkles } from "lucide-react";
import { useDrawerHandoff } from "@/components/glass/drawer-handoff";
import { useSidebar } from "@/components/sidebar-state";
import { Button } from "@/components/ui/button";
import { RAIL_ICON_SIZE, RAIL_ITEM_CLASS, RAIL_TOOLTIP_CLASS } from "@/components/sidebar-rail-utils";
import { Tooltip } from "@/components/ui/tooltip";
import { preloadAgentPanel } from "./agent-panel-lazy";
import type { AssistantToggleState } from "./assistant-open-state";
import { useT } from "@/lib/i18n/use-t";

/**
 * The Assistant item in the sidebar's More section, listed only while keyboard shortcuts are off (otherwise `.` and
 * the command palette open the assistant). In the collapsed icon rail it is an icon with a tooltip, like the rail's
 * other items; absent while the assistant is off.
 */
export function AssistantNavItem({ assistant }: { assistant: AssistantToggleState }) {
	const t = useT();
	const { minimal } = useSidebar();
	const handOff = useDrawerHandoff();
	if (!assistant.available) return null;
	const label = assistant.open ? t("Close email assistant") : t("Open email assistant");
	const button = (
		<Button
			type="button"
			variant="ghost"
			size="sm"
			data-nav-item=""
			className={clsx(
				assistant.open ? "bg-blue-50 text-blue-700" : "text-neutral-600",
				minimal
					? RAIL_ITEM_CLASS
					: "h-9 w-full justify-start gap-3 rounded-lg px-3 text-sm font-normal pointer-coarse:h-11",
			)}
			onPointerEnter={() => void preloadAgentPanel().catch(() => undefined)}
			onClick={() => handOff(assistant.toggle)}
			aria-label={label}
			aria-expanded={assistant.open}
			aria-controls="email-assistant-panel"
		>
			<Sparkles size={minimal ? RAIL_ICON_SIZE : 16} />
			{!minimal && t("Assistant")}
		</Button>
	);
	return minimal ? (
		<Tooltip label={label} placement="right" className={RAIL_TOOLTIP_CLASS}>
			{button}
		</Tooltip>
	) : (
		button
	);
}

/** The phone header's assistant button; absent while the assistant is off. */
export function AssistantIconButton({ assistant }: { assistant: AssistantToggleState }) {
	const t = useT();
	if (!assistant.available) return null;
	return (
		<Button
			type="button"
			variant="ghost"
			size="sm"
			className={clsx(
				"pointer-coarse:h-11 pointer-coarse:w-11",
				assistant.open ? "bg-blue-50 text-blue-700" : "text-neutral-600",
			)}
			onPointerEnter={() => void preloadAgentPanel().catch(() => undefined)}
			onClick={assistant.toggle}
			aria-label={assistant.open ? t("Close email assistant") : t("Open email assistant")}
			aria-expanded={assistant.open}
			aria-controls="email-assistant-panel"
		>
			<Sparkles className="h-5 w-5" />
		</Button>
	);
}
