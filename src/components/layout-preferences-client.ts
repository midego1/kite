import { checkSessionUser, getAuthHeaders } from "@/lib/auth/client";
import { hasAccountMoved } from "@/lib/auth/tab-account";
import type { LayoutPreferences, LayoutPreferencesResponse } from "@/lib/preferences/layout-types";
import {
	isRetryableLayoutLoad,
	LAYOUT_LOAD_RETRY_DELAYS_MS,
	LAYOUT_PREFERENCES_APPLIED_EVENT,
	LAYOUT_SETTLED_EVENT,
	LAYOUT_SYNC_CHANGE_EVENT,
	LAYOUT_SYNC_DEVICE_KEY,
	type LayoutSaveMarks,
	layoutStorageEntries,
	withoutKeys,
	withoutSavedSince,
} from "./layout-preferences-utils";
import { CONVERSATION_VIEW_CHANGE_EVENT } from "./messages/conversation-view-utils";
import { READING_LAYOUT_CHANGE_EVENT } from "./messages/reading-layout-utils";

const LAYOUT_API = "/api/settings/layout";
/** Dragging the list fires a size per frame; only where it stops is saved. */
const SAVE_DELAY_MS = 600;

/**
 * The account's layout follows it to every browser: `localStorage` stays the cache every view reads, this
 * module loads the account's choices into it once the session is known and saves each choice made here.
 * Before migration 0080, or with the device switch off, it does nothing and the layout stays in the browser.
 *
 * While the account's layout loads, choices made here wait (and win over the loaded ones); once it loaded,
 * or every attempt failed, they are saved. Saves merge on the server, so saving without a load is safe, except for
 * whole maps (the label colours), which replace the saved one: those must only be saved from what the account's
 * layout was merged into, so housekeeping that saves without a choice (`isLayoutSettled`) waits for the load.
 */
let session: { userId: string; loading: boolean; loaded: boolean } | null = null;
let unsaved: LayoutPreferences = {};
let timer: ReturnType<typeof setTimeout> | undefined;
/**
 * The server cannot store a layout (before migration 0080): nothing is loaded or saved again until a reload or
 * the next session (`stopLayoutSync`).
 */
let unavailable = false;
/** Orders loads against saves, so a load answered after a save cannot put the saved choice back. */
let tick = 0;
/**
 * The save marks per account. They outlive a sign-out, so the same account signing in again while a save is
 * in flight still keeps a quick load from putting the old value back; another account has its own.
 */
const saveMarks = new Map<string, LayoutSaveMarks>();
/** Counts account switches and sign-outs, so a save answered afterwards leaves the next account alone. */
let generation = 0;

function marksOf(userId: string): LayoutSaveMarks {
	let marks = saveMarks.get(userId);
	if (!marks) saveMarks.set(userId, (marks = new Map()));
	return marks;
}

function markSaves(userId: string, layout: LayoutPreferences, inFlight: 1 | -1): void {
	tick += 1;
	const marks = marksOf(userId);
	for (const key of Object.keys(layout)) {
		const mark = marks.get(key) ?? { touched: 0, inFlight: 0 };
		marks.set(key, { touched: tick, inFlight: Math.max(0, mark.inFlight + inFlight) });
	}
}

/** Forgets the previous account's unsaved choices; its saves in flight keep their marks until answered. */
function forgetAccount(): void {
	clearTimeout(timer);
	unsaved = {};
	generation += 1;
}

function browserStorage(): Storage | null {
	try {
		return window.localStorage;
	} catch {
		return null;
	}
}

/**
 * Whether the account's layout has been merged into this browser, or never will be (sync off on this device, or not
 * stored yet before migration 0080). Saving something nobody chose just now (a cleanup) before this could overwrite
 * what another device saved.
 */
export function isLayoutSettled(): boolean {
	if (!isLayoutSyncEnabled() || unavailable) return true;
	return session !== null && session.loaded;
}

function announceSettled(): void {
	window.dispatchEvent(new Event(LAYOUT_SETTLED_EVENT));
}

export function isLayoutSyncEnabled(): boolean {
	try {
		return browserStorage()?.getItem(LAYOUT_SYNC_DEVICE_KEY) !== "off";
	} catch {
		return false;
	}
}

/** The device switch: off keeps this browser's layout to itself; on loads the account's layout again. */
export function setLayoutSyncEnabled(enabled: boolean): void {
	try {
		if (enabled) browserStorage()?.removeItem(LAYOUT_SYNC_DEVICE_KEY);
		else browserStorage()?.setItem(LAYOUT_SYNC_DEVICE_KEY, "off");
	} catch {
		// Blocked storage: nothing is remembered either way.
	}
	unsaved = {};
	window.dispatchEvent(new Event(LAYOUT_SYNC_CHANGE_EVENT));
	if (enabled && session) void startLayoutSync(session.userId);
}

/** Saves a choice made in this browser to the account, shortly after the last change. */
export function queueLayoutSave(layout: LayoutPreferences): void {
	if (!isLayoutSyncEnabled() || unavailable) return;
	unsaved = { ...unsaved, ...layout };
	if (!session || session.loading) return;
	clearTimeout(timer);
	timer = setTimeout(() => void flushLayoutSave(), SAVE_DELAY_MS);
}

/**
 * Sends the unsaved choices now; `keepalive` lets it finish while the page is closing. Choices made while
 * the account's layout loads normally wait for it, but a page that is going away (`closing`) sends them
 * anyway: saves merge on the server, and the save marks keep a later load from putting them back.
 */
export async function flushLayoutSave({ closing = false }: { closing?: boolean } = {}): Promise<void> {
	clearTimeout(timer);
	if (!session || (session.loading && !closing) || unavailable || !Object.keys(unsaved).length) return;
	// Another account is signed in: the choices wait until this tab's own is back (LayoutPreferencesSync).
	if (hasAccountMoved()) return;
	const layout = unsaved;
	const sentFor = generation;
	const { userId } = session;
	unsaved = {};
	markSaves(userId, layout, 1);
	try {
		const response = await fetch(LAYOUT_API, {
			method: "PATCH",
			headers: getAuthHeaders({ "Content-Type": "application/json" }),
			body: JSON.stringify({ layout }),
			keepalive: true,
		});
		// The table went missing (a restore from before 0080): stay with this browser's layout. An answer for the
		// previous account says nothing about the next one, which asks the server again.
		if (response.status === 409 && sentFor === generation) unavailable = true;
		// Refused because the session is no longer this account's: kept for when it is.
		if (response.status === 401 && sentFor === generation) {
			unsaved = { ...layout, ...unsaved };
			void checkSessionUser();
		}
	} catch {
		// Offline: the choice is in this browser already and goes with the next one, for the same account.
		if (sentFor === generation) unsaved = { ...layout, ...unsaved };
	} finally {
		// The marks are the sending account's, whoever is signed in now.
		markSaves(userId, layout, -1);
	}
}

/** Writes the account's layout into this browser and tells the open views, only when something differs. */
function applyLayout(layout: LayoutPreferences, userId: string): void {
	const storage = browserStorage();
	if (!storage) return;
	let changed = false;
	try {
		for (const [key, value] of layoutStorageEntries(layout, userId)) {
			if (storage.getItem(key) === value) continue;
			storage.setItem(key, value);
			changed = true;
		}
	} catch {
		// Full or blocked storage: the views keep what they show.
	}
	if (!changed) return;
	for (const event of [READING_LAYOUT_CHANGE_EVENT, CONVERSATION_VIEW_CHANGE_EVENT, LAYOUT_PREFERENCES_APPLIED_EVENT])
		window.dispatchEvent(new Event(event));
}

function wait(ms: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * One load, retried with backoff while the session stays the same; null when every attempt failed, and while another
 * account is signed in, whose layout must not reach this one's nor the other way round.
 */
async function loadLayout(
	current: NonNullable<typeof session>,
): Promise<{ data: LayoutPreferencesResponse; loadTick: number } | null> {
	for (let attempt = 0; ; attempt += 1) {
		if (hasAccountMoved()) return null;
		tick += 1;
		const loadTick = tick;
		let status: number | null = null;
		try {
			const response = await fetch(LAYOUT_API, { cache: "no-store", headers: getAuthHeaders() });
			if (response.ok) {
				const data = (await response.json()) as LayoutPreferencesResponse;
				return hasAccountMoved() ? null : { data, loadTick };
			}
			status = response.status;
			if (status === 401) void checkSessionUser();
		} catch {
			// The network: tried again below.
		}
		const delay = LAYOUT_LOAD_RETRY_DELAYS_MS[attempt];
		if (delay === undefined || !isRetryableLayoutLoad(status)) return null;
		await wait(delay);
		if (session !== current) return null;
	}
}

/**
 * Loads the account's layout into this browser; called again when the tab comes back. Only choices made
 * after this shipped are saved: what a browser stored before stays its own until the user changes it, so
 * an account never takes on whichever browser happened to load first.
 */
export async function startLayoutSync(userId: string): Promise<void> {
	if (session?.userId !== userId) forgetAccount();
	const current = { userId, loading: true, loaded: false };
	session = current;
	if (!isLayoutSyncEnabled() || unavailable) return;
	const loaded = await loadLayout(current);
	if (session !== current) return;
	// Switched off on this device while the load was out: keep this browser's layout as it is.
	if (!isLayoutSyncEnabled()) {
		current.loading = false;
		announceSettled();
		return;
	}
	if (loaded && !loaded.data.ready) {
		unavailable = true;
		announceSettled();
		return;
	}
	current.loading = false;
	// The server answers only validated choices (`parseStoredLayout`).
	if (loaded?.data.layout)
		applyLayout(withoutKeys(withoutSavedSince(loaded.data.layout, marksOf(userId), loaded.loadTick), unsaved), userId);
	// A load that failed leaves this browser's copy unconfirmed: choices made here still save, but nothing that rewrites
	// a whole map from this copy (a cleanup) may count the account's layout as seen.
	current.loaded = loaded !== null;
	if (current.loaded) announceSettled();
	await flushLayoutSave();
}

/**
 * Signed out or switched accounts: nothing more is saved for the previous one. The next session asks the
 * server again whether it can store a layout.
 */
export function stopLayoutSync(): void {
	forgetAccount();
	session = null;
	unavailable = false;
}
