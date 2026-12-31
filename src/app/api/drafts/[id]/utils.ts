import { NextResponse } from "next/server";
import { and, eq, sql, type SQL } from "drizzle-orm";
import { getDb } from "@/db";
import { messages } from "@/db/schema";
import type { DraftSendableFields } from "@/lib/agent/approvals/snapshot-utils";
import { canOffloadHtmlBodies, forgetOffloadedHtmlBody } from "@/lib/email/bodies";
import { draftVersion, type DraftWords } from "@/lib/email/draft-version";
import { buildSnippet } from "@/lib/email/parse";

type Db = ReturnType<typeof getDb>;

export function selectDraftWithBody(db: Db, userId: string, draftId: string) {
	return db
		.select({
			id: messages.id,
			userId: messages.userId,
			mailboxId: messages.mailboxId,
			fromAddr: messages.fromAddr,
			toAddr: messages.toAddr,
			ccAddr: messages.ccAddr,
			bccAddr: messages.bccAddr,
			subject: messages.subject,
			inReplyTo: messages.inReplyTo,
			references: messages.references,
			threadId: messages.threadId,
			status: messages.status,
			textBody: messages.textBody,
			htmlBody: messages.htmlBody,
		})
		.from(messages)
		.where(eq(messages.id, draftId))
		.limit(1)
		.then(([draft]) => (draft && draft.userId === userId && draft.status === "draft" ? draft : null));
}

/** The versions a request was made on, or null when it does not say: then it goes over whatever is there. */
export function expectedVersions(value: unknown): string[] | null {
	return Array.isArray(value) ? value.filter((version) => typeof version === "string") : null;
}

/**
 * Whether the draft holds words the writer has not seen. What this save would write itself (`writes`) is no other
 * version: the same request came before, and its answer was lost.
 */
export function isOtherVersion(expected: string[] | null, stored: DraftWords, writes?: string): boolean {
	if (!expected) return false;
	const version = draftVersion(stored);
	return version !== writes && !expected.includes(version);
}

/** The draft was changed somewhere else; `version` is what it holds, for a save that goes over it on purpose. */
export function draftChangedResponse(stored: DraftWords) {
	return NextResponse.json(
		{
			error: "This draft was changed somewhere else",
			code: "DRAFT_CHANGED",
			version: draftVersion(stored),
		},
		{ status: 409 },
	);
}

/** The row is still a draft with the words of `read`. */
export function holdsAsRead(read: DraftWords): SQL | undefined {
	const words = ["fromAddr", "toAddr", "ccAddr", "bccAddr", "subject", "textBody", "htmlBody"] as const;
	return and(eq(messages.status, "draft"), ...words.map((word) => sql`${messages[word]} is ${read[word] ?? null}`));
}

/** Writes a save's words. False when `onlyAsRead` and the row no longer holds the words of `read`. */
export async function writeDraft(
	env: CloudflareEnv,
	read: { id: string } & DraftSendableFields,
	next: DraftSendableFields,
	{ onlyAsRead }: { onlyAsRead: boolean },
): Promise<boolean> {
	const db = getDb(env);
	const save = db
		.update(messages)
		.set({ ...next, snippet: buildSnippet(next.textBody, next.htmlBody) })
		.where(and(eq(messages.id, read.id), onlyAsRead ? holdsAsRead(read) : undefined))
		.returning({ id: messages.id });
	// A large imported draft has its HTML outside the row, which a save without HTML would otherwise bring back.
	const mayBeOutside = !read.htmlBody || !next.htmlBody;
	if (!mayBeOutside || !(await canOffloadHtmlBodies(env))) return (await save).length > 0;
	const [saved] = await db.batch([save, forgetOffloadedHtmlBody(db, read.id)]);
	return saved.length > 0;
}
