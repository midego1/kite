"use client";

import { usePathname } from "next/navigation";
import { useIsCompactWidth } from "@/components/sidebar-mobile-utils";
import { useSidebar } from "@/components/sidebar-state";
import { LazySkyBackdrop } from "./sky-backdrop-lazy";
import { useGlassInbox } from "./use-glass-inbox";
import { useInboxView } from "./use-inbox-view";

/** The collapsed rail's width (sidebar-panels.tsx). */
const ICON_RAIL_WIDTH = 72;
/** Side by side's narrowest reader column (21rem in glass-lanes.css) with the gap on either side of it. */
const LANES_READER_COLUMN = 360;

/**
 * The sky, on the mail views of the glass design only. It is told the rail's width, to keep its clouds clear of it, and
 * in Side by side the reader's column, where the kite flies: its usual place is behind a lane there. Below 1200px Side
 * by side has no reader column, so its sky has no kite.
 */
export function GlassSky() {
	const { minimal, width } = useSidebar();
	const glass = useGlassInbox();
	const compact = useIsCompactWidth();
	const [view] = useInboxView(glass);
	// A user folder is always a list.
	const lanes = !usePathname().startsWith("/folders/") && view === "lanes";
	const column = lanes ? (compact ? 0 : LANES_READER_COLUMN) : undefined;
	return glass ? <LazySkyBackdrop railWidth={minimal ? ICON_RAIL_WIDTH : width} column={column} /> : null;
}
