import {
	ANSWER_USER_HEADER,
	START_AUTO_MAILBOX,
	START_GLOBAL,
	START_HAND_OUT_MS,
	START_MAX_AGE_MS,
	START_MAX_PARTS,
	START_PLAN_STORAGE_KEY,
	SESSION_USER_STORAGE_KEY,
	isRememberedStartUrl,
	isStartListUrl,
	startAnswerUser,
	startPlanPage,
	wantsAutoMailbox,
	withMailboxId,
	writeStartPlan,
	type StartRequestHandle,
} from "./start-request-utils";

/**
 * The browser's half of the start-up request (start-request-utils.ts). `takeStartPart` gives `authFetch` the answer
 * the inline script already asked for, once per address; `noteStartUrl` remembers which addresses this page asks for
 * while it starts, so the next start can ask for them before any code has loaded.
 */

/** How long after the page's first list request its other start-up requests are still remembered with it. */
const PLAN_WINDOW_MS = 3_000;

/** After the last part was handed out: time for its caller to read it and put it on screen. */
const SETTLE_MS = 100;

type StartWindow = Window & { [START_GLOBAL]?: StartRequestHandle | null };

const taken = new Set<string>();
/** `performance.now()` when the first part was handed out. */
let firstTakenAt: number | null = null;
/**
 * A read mark moved the counts on screen, so the counts in the start-up answer are from before it. Only the counts: a
 * read mark announces no change to the lists.
 */
let countsMoved = false;
/** Resolves whoever waits for the start-up answer to be used up (`startAnswersTaken`). */
let waiting: (() => void)[] = [];

function endWait(): void {
	const waiters = waiting;
	waiting = [];
	for (const done of waiters) done();
}

/** The user a stored session key names; "legacy-session" (auth/client.ts) names none. */
function userOf(key: string | null | undefined): string | null {
	return key && key !== "legacy-session" ? key : null;
}

/** Who this browser says is signed in now, or null. Read every time: another tab may sign out or switch the account. */
function signedInUser(): string | null {
	try {
		return userOf(localStorage.getItem(SESSION_USER_STORAGE_KEY));
	} catch {
		return null;
	}
}

/**
 * The start-up request while its parts may still be handed out. It left before any code ran, so another tab may have
 * switched this browser to another account since: then it is dropped, and every address is asked for again as the
 * account that is signed in now.
 */
function pending(): StartRequestHandle | null {
	if (typeof window === "undefined") return null;
	const start = (window as StartWindow)[START_GLOBAL];
	if (!start) return null;
	const now = performance.now();
	const fresh = firstTakenAt === null ? now - start.at <= START_MAX_AGE_MS : now - firstTakenAt <= START_HAND_OUT_MS;
	if (fresh && userOf(start.user) === signedInUser()) return start;
	forgetStartRequest();
	return null;
}

/**
 * Drops the start-up answer: it is too old, the account changed (here or in another tab), the mail changed or a caller gave up waiting
 * for it.
 */
export function forgetStartRequest(): void {
	taken.clear();
	countsMoved = false;
	firstTakenAt = null;
	if (typeof window !== "undefined") (window as StartWindow)[START_GLOBAL] = null;
	endWait();
}

/**
 * For a refresh that announces no change of its own, only that one may have been missed (the realtime socket opened):
 * null when it can go out now, else a promise that resolves once the page has every part of the start-up answer it
 * waits for, the answer was dropped, or `START_HAND_OUT_MS` passed. Going out sooner would throw away the answer the
 * page is starting from. A notice of a real change never waits.
 */
export function startAnswersTaken(): Promise<void> | null {
	const start = pending();
	if (!start || taken.size >= start.urls.length) return null;
	return new Promise((resolve) => {
		const limit = window.setTimeout(resolve, START_HAND_OUT_MS);
		waiting.push(() => {
			window.clearTimeout(limit);
			window.setTimeout(resolve, SETTLE_MS);
		});
	});
}

// The answer shows mail as it was when the page loaded. After any change (an action here, new mail, another tab) a
// part nobody took yet would be out of date, so every address is fetched from then on.
if (typeof window !== "undefined") window.addEventListener?.("kite:messages-changed", forgetStartRequest);

if (typeof window !== "undefined")
	window.addEventListener?.("kite:message-counts-delta", () => {
		if ((window as StartWindow)[START_GLOBAL]) countsMoved = true;
	});

/** Whether the start-up request asked for `url`, as sent or with its mailbox left to the server. */
function asked(start: StartRequestHandle, url: string): boolean {
	if (start.urls.includes(url)) return true;
	const open = withMailboxId(url, START_AUTO_MAILBOX);
	return open !== url && start.urls.some((planned) => wantsAutoMailbox(planned) && planned === open);
}

function untilAborted<T>(promise: Promise<T>, signal: AbortSignal | null | undefined): Promise<T> {
	if (!signal) return promise;
	if (signal.aborted) return Promise.reject(signal.reason);
	return new Promise<T>((resolve, reject) => {
		const onAbort = () => reject(signal.reason);
		signal.addEventListener("abort", onAbort, { once: true });
		promise.then(resolve, reject).finally(() => signal.removeEventListener("abort", onAbort));
	});
}

/**
 * Whether `answer` is the signed-in user's. The session key alone cannot tell: another tab's switch changes the
 * cookie a moment before the key, and a request that left in between is answered for the other account. An answer
 * that does not name the user this browser believes is signed in is never handed out.
 */
function isSignedInUsers(answer: Parameters<typeof startAnswerUser>[0]): boolean {
	const user = signedInUser();
	return user === null || startAnswerUser(answer) === user;
}

/**
 * The start-up request's answer for `url` as a response, or null when it has none (not asked for, already handed
 * out, too old, failed): the caller then fetches the address itself. Only a plain GET without headers of its own is
 * ever answered this way, so a request that must read fresh data never is.
 * @public Exercised by the unit tests; the app goes through `startAnswer`.
 */
export function takeStartPart(url: string, init: RequestInit): Promise<Response | null> | null {
	const start = pending();
	if (!start || (init.method && init.method.toUpperCase() !== "GET") || init.body != null) return null;
	if (taken.has(url) || !asked(start, url)) return null;
	if (countsMoved && isRememberedStartUrl(url) && !isStartListUrl(url)) {
		taken.add(url);
		if (taken.size >= start.urls.length) endWait();
		return null;
	}
	return untilAborted(start.response, init.signal).then(
		(answer) => {
			if (pending() !== start) return null;
			if (!answer) {
				forgetStartRequest();
				return null;
			}
			if (!isSignedInUsers(answer)) {
				forgetStartRequest();
				return null;
			}
			if (taken.has(url)) return null;
			// A part the server left out counts as taken too: its caller asks the server now.
			taken.add(url);
			if (taken.size >= start.urls.length) endWait();
			const part = answer.parts.find((candidate) => candidate.url === url);
			if (!part) return null;
			firstTakenAt ??= performance.now();
			const headers = new Headers({ "Content-Type": "application/json" });
			// Every part was answered for the same cookie, so the session part names the user of them all.
			const user = startAnswerUser(answer);
			if (user) headers.set(ANSWER_USER_HEADER, user);
			return new Response(JSON.stringify(part.body), { status: part.status, headers });
		},
		(reason: unknown) => {
			// The caller stopped waiting (a timeout, the boot watchdog): its retry must reach the server itself.
			forgetStartRequest();
			throw reason;
		},
	);
}

/**
 * What `authFetch` asks before it sends a request: the start-up answer for it, or null to send it. Only a plain GET
 * (an address, no headers of the caller's own) is noted for the page's plan or answered from the start-up request.
 */
export function startAnswer(
	input: RequestInfo | URL,
	headers: HeadersInit | undefined,
	init: RequestInit,
): Promise<Response | null> | null {
	if (typeof input !== "string" || headers !== undefined || (init.method ?? "GET").toUpperCase() !== "GET") return null;
	noteStartUrl(input);
	return takeStartPart(input, init);
}

const loadedPage = typeof window === "undefined" || !window.location ? null : startPlanPage(window.location.pathname);
let noted: string[] = [];
let planTimer: number | null = null;
let planClosed = false;

function savePlan(): void {
	planClosed = true;
	planTimer = null;
	// Lists first: they are what the first row waits for.
	const urls = [...noted.filter(isStartListUrl), ...noted.filter((url) => !isStartListUrl(url))];
	if (!loadedPage || startPlanPage(window.location.pathname) !== loadedPage) return;
	try {
		const stored = localStorage.getItem(START_PLAN_STORAGE_KEY);
		const next = writeStartPlan(stored, loadedPage, urls);
		if (next !== stored) localStorage.setItem(START_PLAN_STORAGE_KEY, next);
	} catch {
		// Without storage every start asks the usual way.
	}
}

/**
 * Called for every GET the app sends. While the page it loaded on starts, the list and counts addresses it asks for
 * are kept as that page's plan; a search or a later page of a list never is.
 * @public Exercised by the unit tests; the app goes through `startAnswer`.
 */
export function noteStartUrl(url: string): void {
	if (planClosed || !loadedPage || typeof window === "undefined") return;
	if (startPlanPage(window.location.pathname) !== loadedPage) {
		planClosed = true;
		if (planTimer !== null) window.clearTimeout(planTimer);
		return;
	}
	if (!isRememberedStartUrl(url) || noted.includes(url)) return;
	// Until the page's own list is asked for there is no plan to add to.
	if (planTimer === null && !isStartListUrl(url)) {
		if (noted.length < START_MAX_PARTS) noted.push(url);
		return;
	}
	noted.push(url);
	if (planTimer === null) planTimer = window.setTimeout(savePlan, PLAN_WINDOW_MS);
}

/** Forgets every remembered plan and what this page noted (sign-out, another account): they name mailboxes. */
export function clearStartPlan(): void {
	planClosed = true;
	noted = [];
	if (typeof window === "undefined") return;
	if (planTimer !== null) window.clearTimeout(planTimer);
	planTimer = null;
	try {
		localStorage.removeItem(START_PLAN_STORAGE_KEY);
	} catch {
		// Nothing was stored.
	}
}
