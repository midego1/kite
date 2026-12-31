import { AUTH_SESSION_CHANGED_EVENT, authFetch } from "@/lib/auth/client";
import { D1_PRIMARY_READ_HEADER } from "@/lib/d1-session-utils";
import { draftVersion } from "@/lib/email/draft-version";
import type { ComposeDraftPayload } from "./types";

/*
 * Which version of each draft this tab knows, so that a save can say on which one it was made and the server refuses it
 * when another tab or device wrote the draft since. For the whole tab and not for one composer: what a closed composer
 * is still saving is no other writer to the one that is opened after it.
 */
type Known = {
	/** What the draft held when the server last said so. */
	version: string;
	/** The number of the save that wrote it; an answer to an earlier one, come late, says nothing any more. */
	savedBy: number;
	/** The number of the last save when a composer was shown the draft: answers to earlier ones say nothing new. */
	seenAt?: number;
	/** Saves from here that were not answered, or failed, by number: the draft may hold any of them. */
	asked: Map<string, number>;
};
/** In this tab's session storage: a save cut off by a reload may still land after it, and is no other writer either. */
const KEPT_KEY = "kite-draft-versions";
/** The drafts written last; no more are kept across a reload. */
const MOST_DRAFTS = 10;
type KeptKnown = Omit<Known, "asked"> & { asked: [string, number][] };
const drafts = readKept();
let saves = Math.max(0, ...[...drafts.values()].flatMap(({ savedBy, asked }) => [savedBy, ...asked.values()]));
/** More unanswered saves than this say nothing new, and the request stays small. */
const MOST_ASKED = 30;

function readKept(): Map<string, Known> {
	try {
		const kept = JSON.parse(window.sessionStorage.getItem(KEPT_KEY) ?? "[]") as [string, KeptKnown][];
		return new Map(kept.map(([id, known]) => [id, { ...known, asked: new Map(known.asked) }]));
	} catch {
		// On the server, or a browser that keeps nothing.
		return new Map();
	}
}

function keep() {
	try {
		const kept = [...drafts].slice(-MOST_DRAFTS).map(([id, known]) => [id, { ...known, asked: [...known.asked] }]);
		window.sessionStorage.setItem(KEPT_KEY, JSON.stringify(kept));
	} catch {
		// Without it only a save cut off by a reload is not known again.
	}
}

function set(draftId: string, known: Known | null) {
	// Last again, so the drafts written last are the ones kept.
	drafts.delete(draftId);
	if (known) drafts.set(draftId, known);
	keep();
}

const versionOf = (payload: ComposeDraftPayload) =>
	draftVersion({
		fromAddr: payload.from,
		toAddr: payload.to,
		ccAddr: payload.cc,
		bccAddr: payload.bcc,
		subject: payload.subject,
		textBody: payload.text,
		htmlBody: payload.html,
	});

/** A composer shows the draft as the server gave it, or goes over that version on purpose. */
export function draftSeen(draftId: string, version: string | undefined) {
	if (!version) return set(draftId, null);
	const known = drafts.get(draftId);
	const asked = new Map(known?.asked);
	// A save answered while the draft was being read: what was read may be from before it.
	if (known?.savedBy) asked.set(known.version, known.savedBy);
	set(draftId, { version, savedBy: 0, seenAt: saves, asked });
}

/** The versions the draft may hold without anybody else having written it; undefined when that is not known. */
function expectedVersions(draftId: string): string[] | undefined {
	const known = drafts.get(draftId);
	return known && [known.version, ...known.asked.keys()];
}

/** A save of `payload` goes out: what to send along, and what to call with the answer's status (0: there was none). */
export function draftAsked(draftId: string | null, payload: ComposeDraftPayload) {
	const version = versionOf(payload);
	const number = (saves += 1);
	const expected = draftId ? expectedVersions(draftId) : undefined;
	const asked = draftId ? drafts.get(draftId)?.asked : undefined;
	if (asked) {
		asked.delete(version);
		asked.set(version, number);
		if (asked.size > MOST_ASKED) asked.delete(asked.keys().next().value as string);
		keep();
	}
	return {
		expected,
		answered(status: number, savedId: string | null) {
			if (savedId) saved(savedId, version, number);
			// Refused, so this one did not write. After an error of the server it may have.
			else if (draftId && status >= 400 && status < 500 && status !== 408) {
				const waiting = drafts.get(draftId)?.asked;
				if (waiting?.get(version) === number) waiting.delete(version);
			}
		},
	};
}

function saved(draftId: string, version: string, number: number) {
	const known = drafts.get(draftId);
	if (known && (known.savedBy > number || (known.seenAt ?? 0) >= number)) return;
	const later = [...(known?.asked ?? [])].filter(([, asked]) => asked > number);
	set(draftId, { version, savedBy: number, asked: new Map(later) });
}

/** Deletes a draft as this tab knows it (one that was sent, say): a version from somewhere else stays (409). */
export function deleteKnownDraft(draftId: string): Promise<Response> {
	const query = new URLSearchParams((expectedVersions(draftId) ?? []).map((version) => ["expected", version]));
	return authFetch(`/api/drafts/${draftId}${query.size ? `?${query}` : ""}`, {
		method: "DELETE",
		headers: { [D1_PRIMARY_READ_HEADER]: "1" },
	});
}

if (typeof window !== "undefined")
	window.addEventListener(AUTH_SESSION_CHANGED_EVENT, () => {
		drafts.clear();
		keep();
	});
