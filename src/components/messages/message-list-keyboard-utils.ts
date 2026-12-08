import type { ModifierKey, ShortcutDefinition } from "@/components/shortcuts/types";

/**
 * The row j (`step` 1) or k (`step` -1) moves to: from no focused row, j starts at the first row and k at the
 * last; at either end the focus stays where it is.
 */
export function adjacentRowIndex(count: number, current: number, step: 1 | -1): number {
	if (count === 0) return -1;
	if (current < 0) return step === 1 ? 0 : count - 1;
	return Math.min(count - 1, Math.max(0, current + step));
}

/** The folder list's keys. `useMessageListKeyboard` binds them and the shortcuts sheet lists them. */
export const LIST_KEYS = [
	{ id: "next", key: "j", label: "Next email in the list", category: "Navigation" },
	{ id: "previous", key: "k", label: "Previous email in the list", category: "Navigation" },
	{ id: "open", key: "o", label: "Open email (or Enter)", category: "Navigation" },
	{ id: "select", key: "x", label: "Select email", category: "Selection" },
	{
		id: "extendNext",
		key: "ArrowDown",
		modifiers: ["shift"] as ModifierKey[],
		label: "Extend selection to the next email",
		category: "Selection",
	},
	{
		id: "extendPrevious",
		key: "ArrowUp",
		modifiers: ["shift"] as ModifierKey[],
		label: "Extend selection to the previous email",
		category: "Selection",
	},
	{ id: "archive", key: "e", label: "Archive", category: "Actions" },
	{ id: "trash", key: "#", label: "Move to Trash", category: "Actions" },
] as const satisfies ReadonlyArray<{ id: string } & Omit<ShortcutDefinition, "action">>;

export type ListKeyId = (typeof LIST_KEYS)[number]["id"];

/** The list's key bindings for these handlers. */
export function listShortcuts(actions: Record<ListKeyId, () => void>): ShortcutDefinition[] {
	return LIST_KEYS.map(({ id, ...meta }) => ({ ...meta, action: actions[id] }));
}

/** Keys only the glass list binds, on top of the ones above. */
export const GLASS_LIST_KEYS = [
	{ id: "star", key: "s", unshifted: true, label: "Star or unstar email", category: "Actions" },
	{ id: "read", key: "i", modifiers: ["shift"] as ModifierKey[], label: "Mark as read", category: "Actions" },
	{ id: "unread", key: "u", modifiers: ["shift"] as ModifierKey[], label: "Mark as unread", category: "Actions" },
	{ id: "view", key: "v", unshifted: true, label: "Switch between list and side by side", category: "Navigation" },
] as const satisfies ReadonlyArray<{ id: string } & Omit<ShortcutDefinition, "action">>;

export type GlassListKeyId = (typeof GLASS_LIST_KEYS)[number]["id"];

export function glassListShortcuts(actions: Record<GlassListKeyId, () => void>): ShortcutDefinition[] {
	return GLASS_LIST_KEYS.map(({ id, ...meta }) => ({ ...meta, action: actions[id] }));
}

/**
 * Keys of the side-by-side view: Left and Right move to the lane before or after the focused row's, mirrored with the
 * interface. `MailboxLanes` handles them on the lanes themselves; the shortcuts sheet lists them from here.
 */
export const LANE_KEYS = [
	{ id: "previousLane", key: "ArrowLeft", label: "Previous mailbox, side by side", category: "Navigation" },
	{ id: "nextLane", key: "ArrowRight", label: "Next mailbox, side by side", category: "Navigation" },
] as const satisfies ReadonlyArray<{ id: string } & Omit<ShortcutDefinition, "action">>;

export type LaneKeyId = (typeof LANE_KEYS)[number]["id"];

export function laneShortcuts(actions: Record<LaneKeyId, () => void>): ShortcutDefinition[] {
	return LANE_KEYS.map(({ id, ...meta }) => ({ ...meta, action: actions[id] }));
}
