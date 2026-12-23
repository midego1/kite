import { msg } from "@/lib/i18n/translator";
import type { MessageKey } from "@/lib/i18n/i18n-types";
import type { MessageFolder } from "@/hooks/types";

export type EmptyCopy = { title: MessageKey; text: MessageKey };

const FOLDER_COPY: Partial<Record<MessageFolder, EmptyCopy>> = {
	inbox: { title: msg("Inbox is clear"), text: msg("New mail for the mailboxes you chose appears here.") },
	starred: { title: msg("No starred mail"), text: msg("Use the star on a message to keep it here.") },
	snoozed: { title: msg("Nothing is snoozed"), text: msg("Snooze a message to move it out of the Inbox until later.") },
	sent: { title: msg("No sent mail"), text: msg("Messages you send from these mailboxes are kept here.") },
	drafts: {
		title: msg("No drafts"),
		text: msg("A message you start writing is kept here until you send or discard it."),
	},
	archived: {
		title: msg("Archive is empty"),
		text: msg("Press E to archive a message. It leaves the Inbox and stays searchable."),
	},
	spam: { title: msg("No spam"), text: msg("Mail the filter holds back waits here.") },
	trash: {
		title: msg("Trash is empty"),
		text: msg("Press # to move a message here. Until then there is nothing to restore."),
	},
	screener: {
		title: msg("Nobody new is waiting"),
		text: msg("Mail from senders you have not approved shows up here."),
	},
};

const NO_MATCH: EmptyCopy = { title: msg("No mail matches"), text: msg("Try another search, or turn a filter off.") };

/** The server refused the list, so nothing is known about what the mailbox holds. */
export const NO_MAILBOX: EmptyCopy = {
	title: msg("This mailbox is not available"),
	text: msg("It was removed, or you no longer have access to it."),
};

const CUSTOM_FOLDER: EmptyCopy = {
	title: msg("This folder is empty"),
	text: msg("Messages you move here appear in this list."),
};

/** What an empty list says: a heading and one sentence, per folder, or about the search or filter that is on. */
export function emptyCopy(folder: MessageFolder, customFolder: boolean, filtered: boolean): EmptyCopy {
	if (filtered) return NO_MATCH;
	if (customFolder) return CUSTOM_FOLDER;
	return FOLDER_COPY[folder] ?? CUSTOM_FOLDER;
}
