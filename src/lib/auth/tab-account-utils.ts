import { isAppPath } from "@/components/inbox-design-utils";

/** A tab that loaded itself again this often within `RELOAD_WINDOW_MS` for another account stops doing it by itself. */
export const TOO_MANY_RELOADS = 4;
const RELOAD_WINDOW_MS = 30_000;

/** The reloads in `stored` that still count at `now`. */
export function recentReloads(stored: string | null, now: number): number[] {
	try {
		const times: unknown = JSON.parse(stored ?? "[]");
		if (!Array.isArray(times)) return [];
		return times.filter((time): time is number => typeof time === "number" && now - time < RELOAD_WINDOW_MS);
	} catch {
		return [];
	}
}

/**
 * Where a tab at `pathname` goes for another account: the same page without what belongs to the account it showed (a
 * message, a folder, a record, a search), or the Inbox where nothing is left of it.
 */
export function landingPathForOtherAccount(pathname: string): string {
	const [section = "", page] = pathname.split("/").filter(Boolean);
	if (section === "folders" || section === "compose" || !isAppPath(`/${section}`)) return "/inbox";
	return section === "settings" && page ? `/settings/${page}` : `/${section}`;
}

/** Every text and number in a request body (JSON or a form), trimmed: what a write that succeeded has saved. */
export function savedTexts(body: BodyInit | null | undefined): Set<string> {
	const texts = new Set<string>();
	const add = (value: unknown) => {
		if (typeof value === "string" || typeof value === "number") texts.add(String(value).trim());
	};
	if (body instanceof FormData) for (const value of body.values()) add(value);
	if (typeof body !== "string") return texts;
	try {
		JSON.parse(body, (_key, value: unknown) => {
			add(value);
			return value;
		});
	} catch {
		// Not JSON: nothing in it is known to be a field's text.
	}
	return texts;
}
