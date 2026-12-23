"use client";

import { useRef, type ReactNode } from "react";
import { cn } from "@/lib/utils";
import { saveColumnWidth } from "./column-width-preferences";
import { useGlass } from "./glass/use-glass-inbox";
import { useInterfaceDirection } from "./interface-direction-provider";
import { useSidebar } from "./sidebar-state";
import { railWidth } from "./sidebar-state-utils";
import { ResizableHandle, ResizablePanel, ResizablePanelGroup, usePanelRef } from "./ui/resizable";
import { layoutPixels, pixelsPerPercent } from "./ui/resizable-utils";
import { useSyncedPanel } from "./ui/use-synced-panel";
import { useT } from "@/lib/i18n/use-t";

/** At most this wide the panel is the icon rail, in either design. */
const RAIL_MAX_WIDTH = railWidth(true) + 1;
const SIDEBAR_WIDTH = { min: 200, max: 480 };
const PAGE_MIN_WIDTH = 480;
// Panel ids are DOM ids too, so they carry a prefix.
const SIDEBAR_PANEL_ID = "kite-sidebar-panel";

/**
 * The sidebar and the page beside it as resizable panels. The sidebar collapses to its icon rail when it is
 * dragged narrower than its minimum or toggled from its header; width and rail state are the same
 * preferences the sidebar always used (`kite-column-width:sidebar`, `kite-sidebar-minimal`).
 */
export function SidebarPanels({
	sidebar,
	drawer = false,
	children,
}: {
	sidebar: ReactNode;
	/** The sidebar lies over the page instead of beside it; the page's panel stays where it was. */
	drawer?: boolean;
	children: ReactNode;
}) {
	const t = useT();
	const { minimal, width, userId, setMinimal, setWidth, menuOverResizeHandle } = useSidebar();
	const rtl = useInterfaceDirection() === "rtl";
	const glass = useGlass();
	const panelRef = usePanelRef();
	const changedByPanel = useSyncedPanel(panelRef, minimal, width);
	// Pixels per percent of the group, as the sidebar last reported, to read pixel sizes from a layout.
	const groupScale = useRef(1);
	const saveWidth = (next: number) => {
		// A handle that moved nothing is no choice: the width on screen may be the design's own, which is never saved.
		if (next <= RAIL_MAX_WIDTH || next === width) return;
		saveColumnWidth(userId, "sidebar", next);
		changedByPanel();
		setWidth(next);
	};

	const panels = (
		<ResizablePanelGroup
			id="kite-sidebar-layout"
			orientation="horizontal"
			onLayoutChanged={(layout, meta) => {
				if (meta.isUserInteraction) saveWidth(layoutPixels(layout[SIDEBAR_PANEL_ID], groupScale.current));
			}}
		>
			{drawer ? null : (
				<ResizablePanel
					id={SIDEBAR_PANEL_ID}
					panelRef={panelRef}
					collapsible
					collapsedSize={railWidth(glass)}
					minSize={SIDEBAR_WIDTH.min}
					maxSize={SIDEBAR_WIDTH.max}
					defaultSize={minimal ? railWidth(glass) : width}
					groupResizeBehavior="preserve-pixel-size"
					onResize={(size) => {
						groupScale.current = pixelsPerPercent(size) ?? groupScale.current;
						// The navigation switches to its rail as soon as a drag snaps the panel shut, not only on release.
						const collapsed = size.inPixels <= RAIL_MAX_WIDTH;
						if (collapsed === minimal) return;
						changedByPanel();
						setMinimal(collapsed);
					}}
				>
					{sidebar}
				</ResizablePanel>
			)}
			{drawer ? null : (
				<ResizableHandle
					aria-label={rtl ? t("Resize right menu") : t("Resize left menu")}
					// In the glass design the handle sits in the middle of the gap between the two sheets.
					className={cn("bg-transparent", glass && "mx-[calc((var(--gap)-1px)/2)]")}
					disabled={menuOverResizeHandle}
				/>
			)}
			<ResizablePanel id="kite-page-panel" minSize={drawer ? undefined : PAGE_MIN_WIDTH}>
				{children}
			</ResizablePanel>
		</ResizablePanelGroup>
	);

	return (
		<>
			{drawer ? sidebar : null}
			{panels}
		</>
	);
}
