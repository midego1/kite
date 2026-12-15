import type {
	HomeEmailMeta,
	HomeFolderId,
	HomeMailboxAction,
	HomeMailboxState,
	HomePutAway,
	HomeViewId,
} from "./home-mailbox-types";

/*
 * The mailbox's state and the pure functions that change it. Nothing here touches the network, storage or the
 * DOM, so the server renders the opening state (the Welcome email open) and the client continues from it.
 */

export const FOLDERS: { id: HomeFolderId; label: string }[] = [
	{ id: "inbox", label: "Inbox" },
	{ id: "deploy", label: "Deploy" },
	{ id: "cost", label: "Cost" },
	{ id: "compare", label: "Compare" },
	{ id: "limits", label: "Limits" },
	{ id: "faq", label: "FAQ" },
];

export const WELCOME_ID = "welcome";

/** Old section anchors that name a whole folder, and the email they open. */
const ALIASES: Record<string, string> = { features: "features-intro", faq: "faq-mailflare" };

/** The email a URL hash names, or the Welcome email for an empty, malformed or unknown one. */
export function emailFromHash(hash: string, emails: HomeEmailMeta[]): string {
	let id: string;
	try {
		id = decodeURIComponent(hash.replace(/^#/, ""));
	} catch {
		// A malformed escape (/#%) must not break the page.
		return WELCOME_ID;
	}
	const target = ALIASES[id] ?? id;
	return emails.some((email) => email.id === target) ? target : WELCOME_ID;
}

export function viewTitle(view: HomeViewId): string {
	return view === "starred" ? "Starred" : (FOLDERS.find((folder) => folder.id === view)?.label ?? "Inbox");
}

function matches(email: HomeEmailMeta, query: string, dismissed: boolean): boolean {
	// A dismissed suggestion card no longer shows its draft, so the search must not match it either.
	const text =
		dismissed && email.sample?.suggestion ? email.text.replace(email.sample.suggestion.text, "") : email.text;
	return text.toLowerCase().includes(query.trim().toLowerCase());
}

/** Still in the mailbox: neither denied nor put away. */
function present(state: HomeMailboxState, id: string): boolean {
	return !state.denied.includes(id) && !state.removed.includes(id);
}

/** The rows of a view; a search looks through every folder. */
export function listEmails(state: HomeMailboxState, emails: HomeEmailMeta[]): HomeEmailMeta[] {
	const shown = emails.filter((email) => present(state, email.id));
	if (state.search.trim())
		return shown.filter((email) => matches(email, state.search, state.dismissed.includes(email.id)));
	if (state.view === "starred") return shown.filter((email) => state.starred.includes(email.id));
	return shown.filter((email) => email.folder === state.view);
}

export function unreadCount(state: HomeMailboxState, emails: HomeEmailMeta[], view: HomeViewId): number {
	return emails.filter(
		(email) =>
			!state.read.includes(email.id) &&
			present(state, email.id) &&
			(view === "starred" ? state.starred.includes(email.id) : email.folder === view),
	).length;
}

export function createMailboxState(): HomeMailboxState {
	return {
		view: "inbox",
		openId: WELCOME_ID,
		search: "",
		read: [WELCOME_ID],
		starred: [],
		menuOpen: false,
		// The Welcome email is what a phone opens on, so the page reads without a tap.
		pane: "reader",
		composer: null,
		dismissed: [],
		decided: [],
		denied: [],
		removed: [],
		toast: null,
		contactCard: null,
	};
}

function open(state: HomeMailboxState, emails: HomeEmailMeta[], id: string): HomeMailboxState {
	const email = emails.find((candidate) => candidate.id === id);
	// A denied example is gone from the mailbox: Back, Forward or a typed hash must not bring it back.
	if (!email || state.denied.includes(id)) return state;
	return {
		...state,
		// Opening an email that was put away (Back, a link or Undo) brings it back.
		removed: state.removed.filter((removed) => removed !== id),
		// Opening from the search or a link lands in the email's own folder, so the list and the reader agree
		// once the search is cleared; only Starred keeps its cross-folder list.
		view: state.view === "starred" ? state.view : email.folder,
		openId: id,
		read: state.read.includes(id) ? state.read : [...state.read, id],
		pane: "reader",
		menuOpen: false,
		contactCard: null,
	};
}

const PUT_AWAY: Record<HomePutAway, string> = {
	archive: "Archived",
	delete: "Moved to Trash",
	snooze: "Snoozed until tomorrow",
};

/**
 * Where the reader goes when an email leaves the list: to its neighbour, and a phone goes back to the list. With no
 * neighbour left (the only search result, the only starred email) it shows Welcome, or the first email still there
 * when Welcome is the one leaving, not a blank pane.
 */
function leave(state: HomeMailboxState, emails: HomeEmailMeta[], id: string): Partial<HomeMailboxState> {
	if (state.openId !== id) return {};
	const rows = listEmails(state, emails);
	const at = rows.findIndex((email) => email.id === id);
	const next = rows[at + 1] ?? rows[at - 1];
	const other = [WELCOME_ID, ...emails.map((email) => email.id)].find(
		(candidate) => candidate !== id && present(state, candidate),
	);
	return { openId: next?.id ?? other ?? id, pane: "list" };
}

type Handler<T extends HomeMailboxAction["type"]> = (
	state: HomeMailboxState,
	action: Extract<HomeMailboxAction, { type: T }>,
	emails: HomeEmailMeta[],
) => HomeMailboxState;

const HANDLERS: { [T in HomeMailboxAction["type"]]: Handler<T> } = {
	open: (state, action, emails) => open(state, emails, action.id),
	view: (state, action, emails) => {
		const first = emails.find((email) => email.folder === action.view && present(state, email.id));
		return {
			...state,
			view: action.view,
			search: "",
			menuOpen: false,
			contactCard: null,
			// Wider screens keep a message in the reader; a phone shows the list.
			openId: action.view === "starred" ? state.openId : (first?.id ?? state.openId),
			// Only a shown email becomes read: on a phone the reader is hidden, so the first email stays unread.
			read: first && !action.phone && !state.read.includes(first.id) ? [...state.read, first.id] : state.read,
			pane: "list",
		};
	},
	search: (state, action) => ({ ...state, search: action.text, pane: "list", contactCard: null }),
	star: (state, action) => ({
		...state,
		starred: state.starred.includes(action.id)
			? state.starred.filter((id) => id !== action.id)
			: [...state.starred, action.id],
	}),
	back: (state) => ({ ...state, pane: "list", contactCard: null }),
	toggleMenu: (state) => ({ ...state, menuOpen: !state.menuOpen }),
	closeMenu: (state) => ({ ...state, menuOpen: false }),
	openContact: (state, action) => ({
		...state,
		contactCard: state.contactCard?.address === action.address ? null : { address: action.address, left: action.left },
	}),
	closeContact: (state) => ({ ...state, contactCard: null }),
	// An email counts as read once it is shown: a folder tapped on a phone opens its first email unseen.
	markRead: (state, action) =>
		state.read.includes(action.id) ? state : { ...state, read: [...state.read, action.id] },
	// The composer opens over the page, so a menu below lg closes: its Close button would otherwise take the next Tab.
	compose: (state, action) => ({
		...state,
		composer: { to: action.to, subject: action.subject, body: action.body ?? "" },
		contactCard: null,
		menuOpen: false,
	}),
	closeComposer: (state) => ({ ...state, composer: null }),
	dismissSuggestion: (state, action) => ({
		...state,
		dismissed: [...state.dismissed, action.id],
		toast: { text: "Suggestion dismissed", n: (state.toast?.n ?? 0) + 1 },
	}),
	decideSender: (state, action, emails) => {
		const name = emails.find((email) => email.id === action.id)?.sample?.sender.name ?? "this sender";
		// No claim about where denied mail goes: the Screener's own page says that. The example just leaves the Inbox.
		const text = action.approve
			? `Approved. Mail from ${name} now arrives in your Inbox.`
			: `Denied. ${name} can no longer reach your Inbox.`;
		const decided = { ...state, decided: [...state.decided, action.id], toast: { text, n: (state.toast?.n ?? 0) + 1 } };
		if (action.approve) return decided;
		return { ...decided, denied: [...state.denied, action.id], ...leave(state, emails, action.id) };
	},
	putAway: (state, action, emails) => ({
		...state,
		...leave(state, emails, action.id),
		contactCard: null,
		// With nothing else left the email stays in the reader, where it can be put away again.
		removed: state.removed.includes(action.id) ? state.removed : [...state.removed, action.id],
		toast: { text: PUT_AWAY[action.how], n: (state.toast?.n ?? 0) + 1, undo: action.id },
	}),
	undo: (state, action, emails) => ({ ...open(state, emails, action.id), toast: null }),
	send: (state) => ({ ...state, composer: null, toast: { text: "Demo: nothing sent", n: (state.toast?.n ?? 0) + 1 } }),
	toast: (state, action) => ({ ...state, toast: { text: action.text, n: (state.toast?.n ?? 0) + 1 } }),
	dismissToast: (state) => ({ ...state, toast: null }),
	move: (state, action, emails) => {
		const rows = listEmails(state, emails);
		if (rows.length === 0) return state;
		const index = rows.findIndex((email) => email.id === state.openId);
		const next = rows[index < 0 ? 0 : Math.min(rows.length - 1, Math.max(0, index + action.direction))];
		return open(state, emails, next.id);
	},
};

export function reduceMailbox(
	state: HomeMailboxState,
	action: HomeMailboxAction,
	emails: HomeEmailMeta[],
): HomeMailboxState {
	return (HANDLERS[action.type] as Handler<typeof action.type>)(state, action, emails);
}
