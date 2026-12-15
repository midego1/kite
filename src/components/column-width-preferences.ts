import type { ColumnWidthPreference } from "./column-width-preferences-types";

function storageKey(userId: string, column: ColumnWidthPreference) {
	return `kite-column-width:${column}:${userId}`;
}

function immediateStorageKey(column: ColumnWidthPreference) {
	return `kite-column-width:${column}`;
}

/** The keys that say a column's size was set by hand: for this device, and for the account on it when known. */
export function columnWidthChosenKeys(column: ColumnWidthPreference, userId: string | null): string[] {
	const device = `kite-column-width-chosen:${column}`;
	return userId ? [device, `${device}:${userId}`] : [device];
}

/**
 * Whether the size kept for a column is one someone set by hand, so a design's own starting size must not replace it.
 * A size saved before that was recorded counts unless it is the classic default, which was written for everyone.
 */
export function isColumnWidthChosen(userId: string | null, column: ColumnWidthPreference, classicDefault: number) {
	try {
		const own = userId ? localStorage.getItem(storageKey(userId, column)) : null;
		// The account's own size has its own mark; without one the device's size applies, with the device's mark.
		const [device, account] = columnWidthChosenKeys(column, own === null ? null : userId);
		if (localStorage.getItem(account ?? device!) === "true") return true;
		const width = own === null ? readInitialColumnWidth(column, classicDefault, 0, 10_000) : Number(own);
		return Number.isFinite(width) && width !== classicDefault;
	} catch {
		return false;
	}
}

/**
 * Marks a size as set by hand, or takes the mark back. Taking it back touches only the account's own mark when an
 * account is named: the device's mark may be another account's choice.
 */
export function setColumnWidthChosen(userId: string | null, column: ColumnWidthPreference, chosen: boolean) {
	try {
		const keys = columnWidthChosenKeys(column, userId);
		if (chosen) for (const key of keys) localStorage.setItem(key, "true");
		else localStorage.removeItem(keys[keys.length - 1]!);
	} catch {
		// Storage can be unavailable; the choice still applies to this page.
	}
}

/** Where a column's size is kept: for this device, and for the account on this device. */
export function columnWidthStorageKeys(column: ColumnWidthPreference, userId: string): [string, string] {
	return [immediateStorageKey(column), storageKey(userId, column)];
}

export function readInitialColumnWidth(column: ColumnWidthPreference, fallback: number, min: number, max: number) {
	if (typeof window === "undefined") return fallback;
	try {
		let stored = localStorage.getItem(immediateStorageKey(column));
		if (stored === null) {
			const prefix = `${immediateStorageKey(column)}:`;
			const userKeys = Object.keys(localStorage).filter((key) => key.startsWith(prefix));
			if (userKeys.length === 1) stored = localStorage.getItem(userKeys[0]);
		}
		if (stored === null) return fallback;
		const width = Number(stored);
		return Number.isFinite(width) ? Math.max(min, Math.min(max, width)) : fallback;
	} catch {
		return fallback;
	}
}

export function readColumnWidth(
	userId: string,
	column: ColumnWidthPreference,
	fallback: number,
	min: number,
	max: number,
) {
	try {
		const stored = localStorage.getItem(storageKey(userId, column));
		if (stored === null) return fallback;
		const width = Number(stored);
		return Number.isFinite(width) ? Math.max(min, Math.min(max, width)) : fallback;
	} catch {
		return fallback;
	}
}

export function saveColumnWidth(userId: string | null, column: ColumnWidthPreference, width: number) {
	try {
		localStorage.setItem(immediateStorageKey(column), String(width));
		if (userId) localStorage.setItem(storageKey(userId, column), String(width));
	} catch {
		// Storage can be unavailable; resizing still works for this session.
	}
}
