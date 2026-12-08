"use client";

import { useSidebar } from "@/components/sidebar-state";
import { LazySkyBackdrop } from "./sky-backdrop-lazy";
import { useGlassInbox } from "./use-glass-inbox";

/** The collapsed rail's width (sidebar-panels.tsx). */
const ICON_RAIL_WIDTH = 72;

/** The sky, on the mail views of the glass design only. It is told the rail's width, to keep its clouds clear of it. */
export function GlassSky() {
	const { minimal, width } = useSidebar();
	return useGlassInbox() ? <LazySkyBackdrop railWidth={minimal ? ICON_RAIL_WIDTH : width} /> : null;
}
