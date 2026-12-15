/** What the consent screen and Settings → Apps and devices call each app scope. */
const APP_SCOPE_OPTIONS: Readonly<Record<string, { label: string; description: string }>> = {
	"mail:read": {
		label: "Read mail",
		description: "Your mailboxes, folders and messages, with their attachments.",
	},
	"mail:organize": {
		label: "Organize mail",
		description: "Mark as read, star, move, archive and delete messages.",
	},
	"mail:send": {
		label: "Write and send mail",
		description: "Save drafts and send them right away, also from your connected accounts. There is no review in Kite.",
	},
	"calendar:read": {
		label: "See your calendar",
		description: "Your events, with their times, places, notes and attendees.",
	},
	"calendar:write": {
		label: "Change your calendar",
		description: "Add, change and delete events. Invitations to attendees also need permission to send mail.",
	},
	"drive:read": {
		label: "See your files",
		description: "Your files and folders in Drive, and those shared with you, with their contents.",
	},
	"drive:write": {
		label: "Add, change and share files",
		description: "Upload, rename, move and delete files and folders, share them with people and make public links.",
	},
};

/**
 * The read scope each write scope needs, as `APP_OAUTH_READ_FOR_WRITE` on the server says (a unit test keeps the two
 * equal). Kept here so the consent screen's chunk does not load the OAuth server's code.
 */
const READ_FOR_WRITE: Readonly<Record<string, string>> = {
	"calendar:write": "calendar:read",
	"drive:write": "drive:read",
};

/** The label and description of an app scope; an unknown one is shown as it is. */
export function appScopeOption(scope: string): { value: string; label: string; description: string } {
	const option = APP_SCOPE_OPTIONS[scope];
	return option ? { value: scope, ...option } : { value: scope, label: scope, description: "" };
}

/**
 * The app scopes ticked after `scope` is ticked or cleared: ticking a write scope ticks its read scope too, and
 * clearing a read scope clears the write scope that needs it, so the screen can never send a set the server refuses.
 */
export function toggledAppScope(list: readonly string[], scope: string, on: boolean): string[] {
	const ticked = new Set(list);
	if (on) {
		ticked.add(scope);
		const read = READ_FOR_WRITE[scope];
		if (read) ticked.add(read);
	} else {
		ticked.delete(scope);
		for (const [write, read] of Object.entries(READ_FOR_WRITE)) if (read === scope) ticked.delete(write);
	}
	return [...ticked];
}

/** @public Exercised by the unit tests. The write-to-read pairs the consent screen applies. */
export const APP_SCOPE_READ_FOR_WRITE = READ_FOR_WRITE;
