import { and, asc, eq, gt, or, type SQL } from "drizzle-orm";
import { getDb, type AppDatabase } from "@/db";
import { messages } from "@/db/schema";
import {
	countOffloadedBodies,
	loadMessageBodies,
	MessageBodyUnavailableError,
	type TextOnlyReason,
} from "@/lib/email/bodies";
import { withoutTextOnlyMarks } from "@/lib/email/text-only-mark-utils";
import { visibleDraftsCondition } from "@/lib/messages/mailbox-scope";
import { bodyBytesColumn, withStoredBodies } from "@/lib/messages/body-batches";
import { quoteMboxBody } from "./mbox-quote-utils";

function escapeHeader(value: string | null): string {
	return (value ?? "").replace(/\r?\n/g, " ").trim();
}

/** Messages whose metadata is listed per query; the rows carry no bodies, so a page stays small. */
const LIST_PAGE = 100;

type StoredMessage = Pick<
	typeof messages.$inferSelect,
	| "id"
	| "fromAddr"
	| "toAddr"
	| "ccAddr"
	| "inReplyTo"
	| "references"
	| "subject"
	| "providerMessageId"
	| "direction"
	| "status"
	| "createdAt"
	| "textBody"
	| "htmlBody"
>;

function getMboxFromLine(date: Date): string {
	return `From MAILER-DAEMON ${date.toUTCString()}`;
}

type Position = { createdAt: Date; id: string } | null;

/** The part of `scope` after `after`, in the order of the export. */
function scopeAfter(scope: SQL | undefined, after: Position): SQL | undefined {
	if (!after) return scope;
	const sameTime = and(eq(messages.createdAt, after.createdAt), gt(messages.id, after.id));
	return and(scope, or(gt(messages.createdAt, after.createdAt), sameTime));
}

/** The next page of message metadata after `after`, oldest first. */
function listPage(db: AppDatabase, scope: SQL | undefined, after: Position) {
	return db
		.select({
			id: messages.id,
			fromAddr: messages.fromAddr,
			toAddr: messages.toAddr,
			ccAddr: messages.ccAddr,
			inReplyTo: messages.inReplyTo,
			references: messages.references,
			subject: messages.subject,
			providerMessageId: messages.providerMessageId,
			direction: messages.direction,
			status: messages.status,
			createdAt: messages.createdAt,
			bodyBytes: bodyBytesColumn,
		})
		.from(messages)
		.where(scopeAfter(scope, after))
		.orderBy(asc(messages.createdAt), asc(messages.id))
		.limit(LIST_PAGE);
}

/** The export was stopped because the Mail store cannot be reached; `unread` messages still had to be read from it. */
export class ExportUnavailableError extends Error {
	constructor(
		readonly unread: number,
		options?: { cause?: unknown },
	) {
		super("The mail storage cannot be reached", options);
		this.name = "ExportUnavailableError";
	}
}

/** Names a message without its formatted body, and why, in the file itself. */
const TEXT_ONLY_HEADERS: Record<TextOnlyReason, string> = {
	gone: "X-Kite-Body: text only, the formatted version is no longer stored",
	unreadable: "X-Kite-Body: text only, the formatted version could not be read from storage",
};

/**
 * The mailbox as an mbox file. While the store of an offloaded body is out of reach the whole export fails
 * (`ExportUnavailableError`) rather than leaving messages as text in a file the user keeps. One that is gone, or that
 * the store does not hand over, does not come by waiting, so its message is exported as text, says so in a header and
 * counts in `gone` or `unreadable`.
 */
export async function exportMailboxToMbox(
	env: CloudflareEnv,
	mailboxId: string,
	viewerId: string,
): Promise<{ mbox: string; gone: number; unreadable: number }> {
	const db = getDb(env);
	// Drafts go along only for their author.
	const scope = and(eq(messages.mailboxId, mailboxId), visibleDraftsCondition(viewerId));
	const rows: StoredMessage[] = [];
	// D1 fails a query whose result passes 50 MB, so the mailbox is read in pages of metadata, then the
	// bodies of each page in byte-bounded batches, instead of one query holding every body.
	const textOnly = new Map<string, TextOnlyReason>();
	const onTextOnly = (id: string, why: TextOnlyReason) => void textOnly.set(id, why);
	let after: Position = null;
	while (true) {
		const page: Awaited<ReturnType<typeof listPage>> = await listPage(db, scope, after);
		const loaded = await withStoredBodies(db, page);
		try {
			rows.push(...(await loadMessageBodies(env, loaded, { strict: true, onTextOnly })));
		} catch (error) {
			if (!(error instanceof MessageBodyUnavailableError)) throw error;
			throw new ExportUnavailableError(await countOffloadedBodies(db, scopeAfter(scope, after)), { cause: error });
		}
		if (page.length < LIST_PAGE) break;
		after = page[page.length - 1];
	}

	const mbox = rows
		.map((message) => {
			const date = new Date(message.createdAt);
			// A draft's mark for the composer is not part of its text.
			const body = (message.htmlBody && withoutTextOnlyMarks(message.htmlBody)) ?? message.textBody ?? "";
			const why = textOnly.get(message.id);
			const contentType = message.htmlBody ? "text/html" : "text/plain";
			return [
				getMboxFromLine(date),
				`Message-ID: ${escapeHeader(message.providerMessageId || `<${message.id}@kite.local>`)}`,
				`Date: ${date.toUTCString()}`,
				`From: ${escapeHeader(message.fromAddr)}`,
				`To: ${escapeHeader(message.toAddr)}`,
				...(message.ccAddr ? [`Cc: ${escapeHeader(message.ccAddr)}`] : []),
				...(message.inReplyTo ? [`In-Reply-To: <${escapeHeader(message.inReplyTo)}>`] : []),
				...(message.references
					? [
							`References: ${message.references
								.split(/\s+/)
								.filter(Boolean)
								.map((id) => `<${id}>`)
								.join(" ")}`,
						]
					: []),
				`Subject: ${escapeHeader(message.subject)}`,
				`X-Kite-Direction: ${escapeHeader(message.direction)}`,
				`X-Kite-Status: ${escapeHeader(message.status)}`,
				...(why ? [TEXT_ONLY_HEADERS[why]] : []),
				"MIME-Version: 1.0",
				`Content-Type: ${contentType}; charset=utf-8`,
				"Content-Transfer-Encoding: 8bit",
				"",
				quoteMboxBody(body),
				"",
			].join("\r\n");
		})
		.join("\r\n");
	const gone = [...textOnly.values()].filter((why) => why === "gone").length;
	return { mbox, gone, unreadable: textOnly.size - gone };
}
