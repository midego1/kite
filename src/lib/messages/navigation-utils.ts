import type { NavigationCandidate, NavigationGroup, NavigationPlan } from "./navigation-types";

/** At most this many messages opened while unread keep their place among the unread ones (the newest are kept). */
export const NAVIGATION_OPENED_LIMIT = 50;

/** Message ids: `msg_` and a nanoid, or `msg_` and 64 hex digits for delivered mail. */
const MESSAGE_ID = /^[\w-]{1,128}$/;

/**
 * The reader's order is the list's, with the unread entries first: every unread one, newest first, then every read
 * one. An entry opened while unread stays among the unread ones for the rest of the visit (`opened`), so reading it
 * does not move it while the reader steps through. Each neighbour is the first entry one of these queries finds.
 */
export function navigationPlan(group: NavigationGroup): NavigationPlan {
	const query = (wanted: NavigationGroup, bound: NavigationCandidate["bound"]): NavigationCandidate => ({
		group: wanted,
		bound,
		order: bound === "above" || (bound === null && wanted === "unread") ? "asc" : "desc",
	});
	if (group === "unread")
		return {
			// The next unread one, else the newest read one.
			next: [query("unread", "below"), query("read", null)],
			previous: [query("unread", "above")],
		};
	return {
		next: [query("read", "below")],
		// The previous read one, else the oldest unread one.
		previous: [query("read", "above"), query("unread", null)],
	};
}

/** The `unread` parameter: message ids, comma-separated, deduplicated and capped. Anything else is dropped. */
export function parseOpenedIds(value: string | null): string[] {
	if (!value) return [];
	const ids = [...new Set(value.split(",").map((id) => id.trim()))].filter((id) => MESSAGE_ID.test(id));
	return ids.slice(-NAVIGATION_OPENED_LIMIT);
}
