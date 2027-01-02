"use client";

import { usePathname } from "next/navigation";
import { useSidebar } from "@/components/sidebar-state";
import { railWidth } from "@/components/sidebar-state-utils";
import { LazySkyBackdrop } from "./sky-backdrop-lazy";
import { useGlass } from "./use-glass-inbox";
import { useInboxView } from "./use-inbox-view";

/**
 * The sky, behind every signed-in page of the glass design. It is told the rail's width, to keep its clouds clear of
 * it. In Side by side the lanes and the reader take the whole width, so the kite would only fly behind mail: that sky
 * has none (`column` 0).
 */
export function GlassSky() {
	const { minimal, width } = useSidebar();
	const glass = useGlass();
	const [view] = useInboxView(glass);
	// A user folder is always a list.
	const lanes = !usePathname().startsWith("/folders/") && view === "lanes";
	return glass ? (
		<LazySkyBackdrop railWidth={minimal ? railWidth(true) : width} column={lanes ? 0 : undefined} />
	) : null;
}
