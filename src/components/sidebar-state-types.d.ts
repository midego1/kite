import type { ReactNode } from "react";

export type SidebarState = {
	minimal: boolean;
	width: number;
	userId: string | null;
	toggle(): void;
	/** Collapses the sidebar to its icon rail or expands it, and remembers the choice. */
	setMinimal(minimal: boolean): void;
	/** A width someone set by hand, which replaces the design's own. */
	setWidth(width: number): void;
	/** The sidebar is an overlay that opens from a menu button: on phones, and below 1024px in the glass design. */
	mobile: boolean;
	/** The overlay on a window wider than a phone, whose menu button is in the message list's header. */
	drawer: boolean;
	mobileOpen: boolean;
	setMobileOpen(open: boolean): void;
	/** True while a message list header on the page carries the collapse toggle, so the sidebar header drops it. */
	toggleInListHeader: boolean;
	setToggleInListHeader(shown: boolean): void;
	/**
	 * True while the account menu floats over the sidebar's resize handle. The handle is hit-tested by coordinates at
	 * document level, so without this it takes the clicks meant for the menu.
	 */
	menuOverResizeHandle: boolean;
	setMenuOverResizeHandle(over: boolean): void;
};

export type SidebarProviderProps = {
	children: ReactNode;
	expandedWidth?: number;
	mobileOverlay?: boolean;
};

export type SidebarScaffoldProps = {
	header: import("react").ReactNode;
	footer?: import("react").ReactNode;
	/** The account block, pinned under the footer as the last item. */
	account?: import("react").ReactNode;
	children: import("react").ReactNode;
	className?: string;
};
