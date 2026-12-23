"use client";

import { createContext, useContext, useEffect, useLayoutEffect, useState, type ReactNode } from "react";
import { usePathname } from "next/navigation";
import { useAuthMe } from "@/hooks/use-auth-me";
import { useKeyChanged } from "@/hooks/use-synced-state";
import {
	isColumnWidthChosen,
	readColumnWidth,
	readInitialColumnWidth,
	saveColumnWidth,
	setColumnWidthChosen,
} from "./column-width-preferences";
import { isMobileViewport, useIsCompactWidth, useIsDrawerWidth, useIsMobile } from "./sidebar-mobile-utils";
import { useGlass } from "./glass/use-glass-inbox";
import {
	railWidth,
	readAccountSidebarMinimal,
	readInitialSidebarMinimal,
	saveInitialSidebarMinimal,
	sidebarMinimalKey,
	syncInitialSidebarWidth,
} from "./sidebar-state-utils";
import type { SidebarProviderProps, SidebarState } from "./sidebar-state-types";

/** The glass rail's width under 1200px until someone sets one. It is never saved. */
const GLASS_COMPACT_WIDTH = 220;

/** The width on screen: the chosen one, or the glass design's narrower rail while none was chosen. */
function useShownSidebarWidth(glass: boolean, width: number, chosen: boolean): number {
	const compact = useIsCompactWidth();
	return glass && compact && !chosen ? GLASS_COMPACT_WIDTH : width;
}

/** Phones start collapsed; elsewhere this device's choice, before the account's own is read. */
function readStartingMinimal(glass: boolean): boolean {
	return typeof window !== "undefined" && (isMobileViewport() || readInitialSidebarMinimal(glass));
}

const SidebarContext = createContext<SidebarState>({
	minimal: false,
	width: 260,
	userId: null,
	toggle: () => undefined,
	setMinimal: () => undefined,
	setWidth: () => undefined,
	mobile: false,
	drawer: false,
	mobileOpen: false,
	setMobileOpen: () => undefined,
	toggleInListHeader: false,
	setToggleInListHeader: () => undefined,
	menuOverResizeHandle: false,
	setMenuOverResizeHandle: () => undefined,
});

export function SidebarProvider({ children, expandedWidth = 260, mobileOverlay = false }: SidebarProviderProps) {
	const glass = useGlass();
	const sessionUserId = useAuthMe().data?.user?.id ?? null;
	// Read for the first render already: this mounts in the browser only (behind `AuthGuard`), and a menu drawn wide
	// first and as its strip right after would lay the whole page out twice before the first list.
	const [minimal, setMinimal] = useState(() => readStartingMinimal(glass));
	const [width, setWidth] = useState(() => readInitialColumnWidth("sidebar", expandedWidth, 200, 480));
	const [widthChosen, setWidthChosen] = useState(() => isColumnWidthChosen(null, "sidebar", expandedWidth));
	const [widthReady, setWidthReady] = useState(false);
	const [userId, setUserId] = useState<string | null>(sessionUserId);
	const pathname = usePathname();
	const mobile = useIsMobile();
	const [mobileOpen, setMobileOpen] = useState(false);
	const [toggleInListHeader, setToggleInListHeader] = useState(false);
	const [menuOverResizeHandle, setMenuOverResizeHandle] = useState(false);
	const narrow = useIsDrawerWidth();
	const drawer = mobileOverlay && !mobile && glass && narrow;
	const shownWidth = useShownSidebarWidth(glass, width, widthChosen);
	// Overlay layouts have no minified rail: the menu is either fully shown over the page or hidden.
	const overlay = (mobileOverlay && mobile) || drawer;

	// Collapse on first load and after every navigation on phones, so the overlay never sticks open.
	const mobileChanged = useKeyChanged(mobile);
	const navigationChanged = useKeyChanged(pathname);
	const overlayChanged = useKeyChanged(overlay);
	if (mobileChanged || navigationChanged || overlayChanged) {
		setMobileOpen(false);
		if (mobile) setMinimal(true);
		else if (mobileChanged) setMinimal(readInitialSidebarMinimal(glass));
	}

	useLayoutEffect(() => {
		// Persisted preferences are only readable in the browser and must apply before paint.
		// eslint-disable-next-line react-hooks/set-state-in-effect
		setMinimal(readStartingMinimal(glass));
		setWidth(readInitialColumnWidth("sidebar", expandedWidth, 200, 480));
		setWidthChosen(isColumnWidthChosen(null, "sidebar", expandedWidth));
		const frame = requestAnimationFrame(() => setWidthReady(true));
		return () => cancelAnimationFrame(frame);
	}, [expandedWidth, glass]);

	useLayoutEffect(() => {
		syncInitialSidebarWidth(minimal ? railWidth(glass) : width);
	}, [width, minimal, glass]);

	useEffect(() => {
		// The sidebar preference is cosmetic, so every failure here degrades to the default.
		if (!sessionUserId) return;
		// Must run after the layout effect above so per-account preferences override the device default.
		// eslint-disable-next-line react-hooks/set-state-in-effect
		setUserId(sessionUserId);
		if (isMobileViewport()) return;
		try {
			setMinimal(readAccountSidebarMinimal(sessionUserId, glass));
			const savedWidth = readColumnWidth(
				sessionUserId,
				"sidebar",
				readInitialColumnWidth("sidebar", expandedWidth, 200, 480),
				200,
				480,
			);
			// Read before the width is written under the account, while it may still have none of its own.
			const chosen = isColumnWidthChosen(sessionUserId, "sidebar", expandedWidth);
			setWidth(savedWidth);
			setWidthChosen(chosen);
			saveColumnWidth(sessionUserId, "sidebar", savedWidth);
			setColumnWidthChosen(sessionUserId, "sidebar", chosen);
		} catch {
			// Storage can be unavailable in private windows; keep the default.
		}
		// eslint-disable-next-line react-hooks/exhaustive-deps -- applied once per signed-in account and design, not on width prop changes
	}, [sessionUserId, glass]);

	// Remembers the rail per device and per account; phones always start collapsed, so they never save it.
	function saveMinimal(next: boolean) {
		if (isMobileViewport()) return;
		saveInitialSidebarMinimal(next, glass);
		try {
			if (userId) localStorage.setItem(`${sidebarMinimalKey(glass)}:${userId}`, String(next));
		} catch {
			// Storage can be unavailable in private windows; the choice still applies to this page.
		}
	}

	/** A width set by hand; the panels save it. */
	function chooseWidth(next: number) {
		setColumnWidthChosen(userId, "sidebar", true);
		setWidthChosen(true);
		setWidth(next);
	}

	function changeMinimal(next: boolean) {
		setMinimal(next);
		saveMinimal(next);
	}

	function toggle() {
		if (overlay) {
			setMobileOpen((current) => !current);
			return;
		}
		changeMinimal(!minimal);
	}

	return (
		<SidebarContext.Provider
			value={{
				minimal: !overlay && minimal,
				width: shownWidth,
				userId,
				toggle,
				setMinimal: changeMinimal,
				setWidth: chooseWidth,
				mobile: overlay,
				drawer,
				mobileOpen,
				setMobileOpen,
				toggleInListHeader,
				setToggleInListHeader,
				menuOverResizeHandle,
				setMenuOverResizeHandle,
			}}
		>
			<div
				className="h-full"
				style={
					{
						"--sidebar-width": widthReady
							? `${minimal ? railWidth(glass) : shownWidth}px`
							: `var(--persisted-sidebar-width, ${expandedWidth}px)`,
						"--sidebar-transition-duration": widthReady ? "200ms" : "0ms",
					} as React.CSSProperties
				}
			>
				{children}
			</div>
		</SidebarContext.Provider>
	);
}

/** What is inside is drawn as in the expanded menu, wherever it is: the strip's "More" panel lists what it left out. */
export function ExpandedMenu({ children }: { children: ReactNode }) {
	const sidebar = useContext(SidebarContext);
	return <SidebarContext.Provider value={{ ...sidebar, minimal: false }}>{children}</SidebarContext.Provider>;
}

export function useSidebar() {
	return useContext(SidebarContext);
}
