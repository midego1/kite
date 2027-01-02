import {
	COARSE_POINTER_QUERY,
	PHONE_SHELL_MAX_WIDTH,
	touchTabletDefaultsToRail,
	UNFOLDED_MAX_WIDTH,
} from "./fold-posture-utils";

/** The icon rail's width: the classic icons alone, or the glass design's strip with a word under each. */
export const railWidth = (glass: boolean) => (glass ? 80 : 72);

/**
 * Whether the menu is the icon rail, per design: the glass design starts as its strip, the classic one expanded (and
 * every account has "false" written down for it, so the glass choice cannot share its key).
 */
export const sidebarMinimalKey = (glass: boolean) => (glass ? "kite-glass-rail-minimal" : "kite-sidebar-minimal");

export const sidebarBootstrapScript = `(() => {
	try {
		const glass = localStorage.getItem("kite-inbox-design") === "glass";
		const minimalKey = glass ? "kite-glass-rail-minimal" : "kite-sidebar-minimal";
		const widthKey = "kite-column-width:sidebar";
		let minimal = localStorage.getItem(minimalKey);
		let width = localStorage.getItem(widthKey);
		if (minimal === null) {
			const keys = Object.keys(localStorage).filter((key) => key.startsWith(minimalKey + ":"));
			if (keys.length === 1) minimal = localStorage.getItem(keys[0]);
		}
		if (width === null) {
			const keys = Object.keys(localStorage).filter((key) => key.startsWith(widthKey + ":"));
			if (keys.length === 1) width = localStorage.getItem(keys[0]);
		}
		if (minimal === null && glass) minimal = "true";
		if (minimal === null) {
			const innerWidth = window.innerWidth || document.documentElement.clientWidth || 0;
			let coarsePointer = false;
			try {
				coarsePointer = window.matchMedia(${JSON.stringify(COARSE_POINTER_QUERY)}).matches;
			} catch {}
			if (coarsePointer && innerWidth > ${PHONE_SHELL_MAX_WIDTH} && innerWidth < ${UNFOLDED_MAX_WIDTH}) minimal = "true";
		}
		if (minimal === "true") document.documentElement.style.setProperty("--persisted-sidebar-width", glass ? "80px" : "72px");
		else if (width !== null && Number.isFinite(Number(width))) document.documentElement.style.setProperty("--persisted-sidebar-width", Math.max(200, Math.min(480, Number(width))) + "px");
	} catch {}
})();`;

export function syncInitialSidebarWidth(width: number): void {
	if (typeof document === "undefined") return;
	document.documentElement.style.setProperty("--persisted-sidebar-width", `${width}px`);
}

export function readInitialSidebarMinimal(glass: boolean): boolean {
	if (typeof window === "undefined") return false;
	try {
		const storageKey = sidebarMinimalKey(glass);
		const saved = localStorage.getItem(storageKey);
		if (saved !== null) return saved === "true";
		const userKeys = Object.keys(localStorage).filter((key) => key.startsWith(`${storageKey}:`));
		if (userKeys.length === 1) return localStorage.getItem(userKeys[0]) === "true";
		if (glass) return true;
		let coarsePointer = false;
		try {
			coarsePointer = window.matchMedia(COARSE_POINTER_QUERY).matches;
		} catch {
			// matchMedia can be unavailable in some embedded contexts; keep the desktop default.
		}
		return touchTabletDefaultsToRail(window.innerWidth, coarsePointer);
	} catch {
		return false;
	}
}

export function saveInitialSidebarMinimal(minimal: boolean, glass: boolean): void {
	try {
		localStorage.setItem(sidebarMinimalKey(glass), String(minimal));
	} catch {
		// Storage can be unavailable in private windows.
	}
}

/** The account's own choice, else the device's. Only the classic one is written down here, as it always was. */
export function readAccountSidebarMinimal(userId: string, glass: boolean): boolean {
	const key = `${sidebarMinimalKey(glass)}:${userId}`;
	const stored = localStorage.getItem(key);
	const minimal = stored === null ? readInitialSidebarMinimal(glass) : stored === "true";
	if (glass) return minimal;
	saveInitialSidebarMinimal(minimal, false);
	localStorage.setItem(key, String(minimal));
	return minimal;
}
