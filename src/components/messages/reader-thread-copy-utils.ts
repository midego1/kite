import type { ThreadMessage } from "@/hooks/types";
import type { KeptConversation, KeptMessage } from "@/lib/local-copy/conversation-copy-types";
import { LOCAL_COPY_ROW_FIELDS } from "@/lib/local-copy/local-copy-utils";
import type { ReaderThreadResponse } from "./reader-thread-types";
import { deriveSenderAuthWarning } from "./sender-auth-warning-utils";

/** Mail that has arrived or gone out for good. Drafts, waiting and failed sends, held mail, spam and Trash are not. */
const SETTLED_STATUSES = new Set(["received", "sent", "archived"]);

/** What the reader draws of a message beyond its list row. Attachments are their names, types and sizes, never files. */
const KEPT_FIELDS = [...LOCAL_COPY_ROW_FIELDS, "textBody", "htmlBody", "attachments"] as const;

/**
 * A picture written into the HTML itself (`data:image/png;base64,…`): it is the picture, not a link to one, and no
 * file is ever kept. Anything that may be such an address counts; words such as "Your data: name" do not.
 */
const WRITTEN_IN_PICTURE = /data\s*:(?:(?!\s|<|$)|[^"'<>,]{0,300}(?:image|base64))/i;

/** The HTML as a browser reads an address in it: entities and CSS escapes resolved, tabs and line breaks left out. */
function readAsAddress(html: string): string {
	return html
		.replace(/&#(?:x([\da-f]+)|(\d+));?/gi, (_, hex, decimal) =>
			String.fromCharCode(hex ? parseInt(hex, 16) : Number(decimal)),
		)
		.replace(/&bsol;/gi, "\\")
		.replace(/\\([\da-f]{1,6})\s?/gi, (_, hex) => String.fromCharCode(parseInt(hex, 16)))
		.replace(/&colon;/gi, ":")
		.replace(/[\t\n\r\f\\]|&tab;|&newline;/gi, "");
}

function keptMessage(message: ThreadMessage): KeptMessage {
	const kept: Record<string, unknown> = {};
	for (const field of KEPT_FIELDS) if (field in message) kept[field] = message[field];
	return { ...kept, id: message.id };
}

/**
 * Whether the message looks the same without the fields the copy leaves out: a Bcc line or a warning about the sender
 * would be missing until the server answers, so such a message is not kept at all. Nor is one whose sender waits for a
 * Screener decision, one with a picture in its HTML, or one whose HTML could not be read.
 */
function isKeepable(message: ThreadMessage): boolean {
	return (
		SETTLED_STATUSES.has(message.status) &&
		!message.sendState &&
		!message.bccAddr &&
		!message.screenerPending &&
		!message.htmlBodyMissing &&
		!WRITTEN_IN_PICTURE.test(readAsAddress(message.htmlBody ?? "")) &&
		deriveSenderAuthWarning(message.spamSignals, message.spoofedContact) === null
	);
}

/**
 * The reader's answer as mail kept in this browser holds it (src/lib/local-copy/), or null when it may not be kept:
 * one message in it that is not settled, or that would be shown without its warning, keeps the whole conversation out.
 */
export function keptConversation(messageId: string, answer: ReaderThreadResponse): KeptConversation | null {
	const { threadId, messages = [], opened } = answer;
	if (!opened || opened.sendState || opened.spoofedContact) return null;
	const all = opened.message ? [...messages, opened.message] : messages;
	if (!all.some((message) => message.id === messageId) || !all.every(isKeepable)) return null;
	return {
		threadId,
		messages: messages.map(keptMessage),
		opened: {
			...(opened.message ? { message: keptMessage(opened.message) } : {}),
			unsubscribeUrl: opened.unsubscribeUrl,
			mailingList: opened.mailingList,
		},
	};
}

/** The messages of `known` that `answer`, the conversation asked for again, no longer has as settled mail. */
export function noLongerSettled(known: readonly ThreadMessage[], answer: ReaderThreadResponse): string[] {
	const settled = new Set((answer.messages ?? []).filter(isKeepable).map(({ id }) => id));
	return known.map(({ id }) => id).filter((id) => !settled.has(id));
}

/** What vinext and Next.js send with every API answer that sets no policy of its own, the lists' answers included. */
const FRAMEWORK_CACHE_CONTROL = "private, no-cache, no-store, max-age=0, must-revalidate";

/**
 * Whether the server marked this answer as one not to store. The framework's default says `no-store` for every
 * answer, so only a policy that a route chose itself counts; an unknown value with `no-store` counts as chosen.
 */
export function isMarkedNoStore(cacheControl: string | null): boolean {
	if (!cacheControl || cacheControl.trim().toLowerCase() === FRAMEWORK_CACHE_CONTROL) return false;
	return cacheControl.toLowerCase().includes("no-store");
}
