/**
 * The start-up request: one `GET /api/start` that carries the answers of the requests a mail view otherwise makes one
 * after another before its first row (the session, the mailboxes, then the list) and of its counts. An inline script
 * in <head> sends it before any application code has loaded (`startRequestScript`), and `authFetch` hands each answer
 * to the code that asks for that address (start-request.ts), so nothing else about loading changes.
 *
 * The server runs the route handlers of exactly those addresses with the browser's own request headers, so every
 * part is authorised as it would be when asked for alone, and every address still answers by itself.
 *
 * Which addresses to ask for is remembered per page in localStorage (`START_PLAN_STORAGE_KEY`): addresses only (the
 * folder, the mailbox ids, the time zone), never a search and never anything a server answered. No mail is stored.
 */

const START_ROUTE = "/api/start";
/** The query parameter that names one part; repeated. */
const START_PART_PARAM = "u";
/** localStorage: `{ [page]: string[] }`, the addresses the page asked for when it last started. */
export const START_PLAN_STORAGE_KEY = "kite-start-plan";
/** localStorage: the signed-in user's id (`SESSION_STORAGE_KEY` in auth/client.ts, repeated here for the inline scripts). */
export const SESSION_USER_STORAGE_KEY = "kite-session-user";
/**
 * The response header that names the user the mailboxes, a message list or its counts were answered for. The browser
 * keeps such an answer only under that name (local-copy.ts): the session cookie decides whose mail it is, and another
 * tab can change the cookie without this one knowing.
 */
export const ANSWER_USER_HEADER = "X-Kite-User";
/** The property of `window` the inline script leaves its request on. */
export const START_GLOBAL = "__kiteStart";
/**
 * Stands for "the mailbox a browser without a remembered one opens" as a `mailboxId`: the server puts the id in,
 * the way `MailboxProvider` chooses it. No mailbox id looks like this.
 */
export const START_AUTO_MAILBOX = "~start";
/** The session and the mailboxes always come along; these are the parts a page may add. */
export const START_MAX_PARTS = 6;
/**
 * Pages remembered at most; the oldest is dropped.
 * @public Exercised by the unit tests.
 */
export const START_MAX_PAGES = 12;
/**
 * How long after the page started the first part may still be handed out: a slow load takes this long to get its
 * code. Later the address is fetched as usual.
 */
export const START_MAX_AGE_MS = 30_000;
/**
 * Once the first part was handed out the page is running, and whatever it does not ask for within these few
 * seconds is fetched as usual: a part waiting longer would show mail as it was when the page loaded.
 */
export const START_HAND_OUT_MS = 5_000;
/**
 * The server's time for one list or counts part. A part that takes longer is left out and the browser asks for it
 * alone, so the answer always leaves well inside the session check's own timeout (`AUTH_ME_TIMEOUT_MS`, 6 s).
 */
export const START_PART_BUDGET_MS = 3_000;

export const START_SESSION_URL = "/api/auth/me";
export const START_MAILBOXES_URL = "/api/mailboxes";
const LIST_PATH = "/api/messages";
const COUNTS_PATH = "/api/messages/counts";

/** A search, a later page or a list by meaning is never remembered: the plan is for the page a start opens on. */
const UNREMEMBERED_PARAMS = ["q", "title", "cursor", "offset", "semantic"];

function splitUrl(url: string): { path: string; query: string } | null {
	if (!url.startsWith("/") || url.startsWith("//") || url.includes("#")) return null;
	const mark = url.indexOf("?");
	return mark === -1 ? { path: url, query: "" } : { path: url.slice(0, mark), query: url.slice(mark + 1) };
}

/**
 * Whether `url` (a path with its query, as the client asks for it) is one a page may add to the start-up request.
 * @public Exercised by the unit tests.
 */
export function isStartPartUrl(url: string): boolean {
	const parts = splitUrl(url);
	if (!parts || url.length > 600) return false;
	return parts.path === COUNTS_PATH || (parts.path === LIST_PATH && parts.query !== "");
}

/** Whether a start may ask for `url` again next time. */
export function isRememberedStartUrl(url: string): boolean {
	const parts = splitUrl(url);
	if (!parts || !isStartPartUrl(url)) return false;
	const params = new URLSearchParams(parts.query);
	return !UNREMEMBERED_PARAMS.some((name) => params.has(name));
}

/** Whether `url` is a message list (the part a page has one of), not its counts. */
export function isStartListUrl(url: string): boolean {
	return splitUrl(url)?.path === LIST_PATH;
}

/**
 * The page a plan belongs to: the folder, without the message open in it, so `/inbox/msg_1` starts like `/inbox`.
 * A user folder keeps its id.
 */
export function startPlanPage(pathname: string): string {
	const segments = pathname.split("/").filter(Boolean);
	return `/${segments.slice(0, segments[0] === "folders" ? 2 : 1).join("/")}`;
}

/**
 * What a browser that remembers nothing asks for on the Inbox: the first page of the mailbox it will open, and that
 * mailbox's counts. `startRequestScript` builds the same two addresses, and `tests/start-request.test.mjs` holds both
 * to what the page really asks for.
 * @public Exercised by the unit tests.
 */
export function defaultStartPlan(page: string, timeZone: string): string[] | null {
	if (page !== "/inbox") return null;
	const list = new URLSearchParams();
	list.set("timeZone", timeZone);
	list.set("direction", "inbound");
	list.set("status", "received");
	list.set("mailboxId", START_AUTO_MAILBOX);
	list.set("limit", "25");
	list.set("group", "thread");
	const counts = new URLSearchParams();
	counts.set("mailboxId", START_AUTO_MAILBOX);
	return [`${LIST_PATH}?${list}`, `${COUNTS_PATH}?${counts}`];
}

function mailboxIdOf(url: string): string | null {
	const parts = splitUrl(url);
	return parts ? new URLSearchParams(parts.query).get("mailboxId") : null;
}

/** Whether the part leaves its mailbox to the server. */
export function wantsAutoMailbox(url: string): boolean {
	return mailboxIdOf(url) === START_AUTO_MAILBOX;
}

/** `url` with its `mailboxId` replaced, every other parameter in place: the address the client will ask for. */
export function withMailboxId(url: string, mailboxId: string): string {
	const parts = splitUrl(url);
	if (!parts) return url;
	const params = new URLSearchParams(parts.query);
	if (!params.has("mailboxId")) return url;
	params.set("mailboxId", mailboxId);
	return `${parts.path}?${params}`;
}

/**
 * The parts of a start-up request, in order, or null when it asks for something that is not a part: only what a
 * page may remember is answered, so never a search, a later page or a list by meaning.
 */
export function parseStartParts(search: URLSearchParams): string[] | null {
	const parts = [...new Set(search.getAll(START_PART_PARAM))];
	if (parts.length > START_MAX_PARTS || !parts.every(isRememberedStartUrl)) return null;
	return parts;
}

/** `work`'s answer, or null when it takes longer than `budgetMs` (its late answer is dropped) or fails. */
export function withinBudget<T>(work: Promise<T>, budgetMs: number): Promise<T | null> {
	return new Promise((resolve) => {
		const timer = setTimeout(() => resolve(null), budgetMs);
		work.then(
			(value) => {
				clearTimeout(timer);
				resolve(value);
			},
			() => {
				clearTimeout(timer);
				resolve(null);
			},
		);
	});
}

/**
 * The mailbox `MailboxProvider` opens when the browser remembers none: the primary one, else the first.
 * `body` is the answer of `/api/mailboxes`.
 */
export function autoMailboxId(body: unknown): string | null {
	const list = (body as { mailboxes?: unknown } | null)?.mailboxes;
	if (!Array.isArray(list)) return null;
	const mailboxes = list as { id?: unknown; isPrimary?: unknown }[];
	const chosen = mailboxes.find((mailbox) => mailbox.isPrimary) ?? mailboxes[0];
	return typeof chosen?.id === "string" ? chosen.id : null;
}

/** One answered part: the address it answers (with the mailbox filled in), and what that address said. */
export type StartPart = { url: string; status: number; body: unknown };
type StartResponse = { parts: StartPart[] };

/** What the inline script leaves on `window[START_GLOBAL]`. */
export type StartRequestHandle = {
	/** `performance.now()` when the request left. */
	at: number;
	/** `SESSION_USER_STORAGE_KEY` when the request left: who this browser said was signed in, or null. */
	user: string | null;
	/** The parts asked for, as sent (a mailbox may still be `START_AUTO_MAILBOX`); the session and mailboxes included. */
	urls: string[];
	/** The answer, or null when the request failed. */
	response: Promise<StartResponse | null>;
};

/**
 * The user a start-up answer is for, as its own session part names them, or null when it names none. The parts are
 * all answered for the session cookie of one request, so this is whose mailboxes and mail the other parts hold,
 * whatever the browser believed when it asked.
 * @public Exercised by the unit tests.
 */
export function startAnswerUser(answer: StartResponse): string | null {
	const session = answer.parts.find((part) => part.url === START_SESSION_URL && part.status === 200);
	const id = (session?.body as { user?: { id?: unknown } } | null | undefined)?.user?.id;
	return typeof id === "string" ? id : null;
}

/** The stored plans with `page` set to `urls` (most recent last), within `START_MAX_PAGES`. */
export function writeStartPlan(raw: string | null, page: string, urls: readonly string[]): string {
	let plans: Record<string, unknown> = {};
	try {
		const parsed = raw ? (JSON.parse(raw) as unknown) : null;
		if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) plans = parsed as Record<string, unknown>;
	} catch {
		// A value that cannot be read is replaced.
	}
	const next = Object.fromEntries(Object.entries(plans).filter(([key]) => key !== page));
	next[page] = urls.filter(isRememberedStartUrl).slice(0, START_MAX_PARTS);
	const keys = Object.keys(next);
	for (const key of keys.slice(0, Math.max(0, keys.length - START_MAX_PAGES))) delete next[key];
	return JSON.stringify(next);
}

/**
 * Runs in <head> before any other request of the app: on a mail view whose plan is remembered, or on the Inbox,
 * it sends the start-up request and leaves the pending answer on `window` for `authFetch`. It reads the same time
 * zone `getUserTimeZone` does, and does nothing on any other page.
 */
export const startRequestScript = `(() => {
	try {
		const segments = location.pathname.split("/").filter(Boolean);
		const page = "/" + segments.slice(0, segments[0] === "folders" ? 2 : 1).join("/");
		let timeZone = "";
		try {
			const saved = JSON.parse(localStorage.getItem("kite-user-time-zone") || "null");
			if (saved && typeof saved.timeZone === "string") timeZone = new Intl.DateTimeFormat("en-US", { timeZone: saved.timeZone }).resolvedOptions().timeZone;
		} catch {}
		if (!timeZone) timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
		let urls = null;
		try {
			const plans = JSON.parse(localStorage.getItem(${JSON.stringify(START_PLAN_STORAGE_KEY)}) || "null");
			if (plans && Array.isArray(plans[page]) && plans[page].length) urls = plans[page].filter((url) => typeof url === "string").slice(0, ${START_MAX_PARTS});
		} catch {}
		if (!urls && page === "/inbox") {
			const auto = ${JSON.stringify(START_AUTO_MAILBOX)};
			urls = [
				"${LIST_PATH}?" + new URLSearchParams({ timeZone, direction: "inbound", status: "received", mailboxId: auto, limit: "25", group: "thread" }),
				"${COUNTS_PATH}?" + new URLSearchParams({ mailboxId: auto }),
			];
		}
		if (!urls || !urls.length) return;
		let user = null;
		try {
			user = localStorage.getItem(${JSON.stringify(SESSION_USER_STORAGE_KEY)});
		} catch {}
		const query = new URLSearchParams();
		for (const url of urls) query.append(${JSON.stringify(START_PART_PARAM)}, url);
		window[${JSON.stringify(START_GLOBAL)}] = {
			at: performance.now(),
			user,
			urls: [${JSON.stringify(START_SESSION_URL)}, ${JSON.stringify(START_MAILBOXES_URL)}].concat(urls),
			response: fetch(${JSON.stringify(START_ROUTE)} + "?" + query, { credentials: "same-origin", cache: "no-store", headers: { "X-Time-Zone": timeZone } })
				.then((response) => (response.ok ? response.json() : null))
				.catch(() => null),
		};
	} catch {}
})();`;
