import { NextResponse } from "next/server";
import { markAiAssistedDraft } from "@/lib/agent/writing-style";
import { and, desc, eq } from "drizzle-orm";
import { getEnv } from "@/lib/cloudflare";
import { getDb, type AppDatabase } from "@/db";
import { messages } from "@/db/schema";
import { messageColumnsWithoutBodies, withStoredBodies } from "@/lib/messages/body-batches";
import { requireSessionUser } from "@/lib/api/auth";
import type { SessionUser } from "@/lib/auth/types";
import { newId } from "@/lib/ids";
import { draftVersion } from "@/lib/email/draft-version";
import { buildSnippet } from "@/lib/email/parse";
import { insertWithAttachmentsOf } from "@/lib/email/message-files";
import { storedFileRefusal } from "@/lib/email/missing-attachment";
import { withoutNewUnansweredPictures } from "@/lib/email/inline-picture-utils";
import type { AttachmentMetadata } from "@/lib/email/attachment-types";
import { getMailboxAccessLevel } from "@/lib/mailboxes/access";
import { isHiddenDraft } from "@/lib/messages/draft-privacy-utils";
import { getDraftSender, readDraftPayload } from "./utils";

export async function GET(request: Request) {
	const env = getEnv();
	const { user, error } = await requireSessionUser(env, request);
	if (error) return error;
	const url = new URL(request.url);
	const mailboxId = url.searchParams.get("mailboxId");
	const db = getDb(env);
	const conditions = [
		eq(messages.userId, user.id),
		eq(messages.direction, "outbound" as const),
		eq(messages.status, "draft"),
	];
	if (mailboxId) conditions.push(eq(messages.mailboxId, mailboxId));

	// Bodies in bounded batches: 100 drafts of any size could pass D1's 50 MB result limit in one query.
	const rows = await withStoredBodies(
		db,
		await db
			.select(messageColumnsWithoutBodies)
			.from(messages)
			.where(and(...conditions))
			.orderBy(desc(messages.createdAt))
			.limit(100),
	);

	return NextResponse.json({ drafts: rows });
}

/** The id of the message a new draft forwards, when the user may read it; another user's draft is not found. */
async function readableForwardSource(db: AppDatabase, user: SessionUser, messageId: string): Promise<string | null> {
	const [source] = await db
		.select({ id: messages.id, mailboxId: messages.mailboxId, status: messages.status, userId: messages.userId })
		.from(messages)
		.where(eq(messages.id, messageId))
		.limit(1);
	if (!source?.mailboxId || isHiddenDraft(source, user.id)) return null;
	const access = await getMailboxAccessLevel(db, user, source.mailboxId);
	return access?.canRead ? source.id : null;
}

/**
 * A forwarded quote can name a picture the original did not carry, or whose file is no longer stored. The new draft does
 * not keep it. In the same write as the draft, so that a failure leaves nothing behind.
 */
function dropMissingPictures(db: AppDatabase, draftId: string, html: string, files: (AttachmentMetadata | null)[]) {
	const copied = files.filter((file) => file !== null);
	const kept = withoutNewUnansweredPictures(html, null, copied);
	if (kept === html) return [];
	return [
		db
			.update(messages)
			.set({ htmlBody: kept || null })
			.where(eq(messages.id, draftId)),
	];
}

export async function POST(request: Request) {
	const env = getEnv();
	const { user, error } = await requireSessionUser(env, request);
	if (error) return error;
	const body = await readDraftPayload(request);
	if (body.response) return body.response;
	const { input } = body;
	const db = getDb(env);
	const sender = await getDraftSender(env, user.id, input, { connectedAccounts: true });
	if ("error" in sender) {
		return NextResponse.json({ error: sender.error }, { status: 403 });
	}
	// Forwarding: the source must be readable by this user before its files are copied.
	const forwardSourceId = input.forwardOfMessageId
		? await readableForwardSource(db, user, input.forwardOfMessageId)
		: null;
	if (input.forwardOfMessageId && !forwardSourceId) {
		return NextResponse.json({ error: "Message not found" }, { status: 404 });
	}

	const draftId = newId("msg");
	const text = input.text ?? "";
	const html = input.html ?? "";

	const insert = db.insert(messages).values({
		id: draftId,
		userId: user.id,
		mailboxId: sender.mailboxId,
		direction: "outbound",
		fromAddr: sender.fromAddr,
		toAddr: input.to ?? "",
		ccAddr: input.cc || null,
		bccAddr: input.bcc || null,
		subject: input.subject ?? null,
		snippet: buildSnippet(text || null, html || null),
		textBody: text || null,
		htmlBody: html || null,
		status: "draft",
		read: true,
		inReplyTo: input.inReplyTo || null,
		references: input.references || null,
		threadId: input.threadId || null,
	});

	let attachments: AttachmentMetadata[] = [];
	let missing: string[] = [];
	if (!forwardSourceId) await insert;
	else {
		try {
			// The draft arrives with the files it forwards, or not at all.
			const also = (files: (AttachmentMetadata | null)[]) => dropMissingPictures(db, draftId, html, files);
			const target = { messageId: draftId, userId: user.id, insert, also };
			({ attachments, missing } = await insertWithAttachmentsOf(env, forwardSourceId, target));
		} catch (err) {
			const refusal = storedFileRefusal(err);
			if (refusal) return refusal;
			throw err;
		}
	}
	await markAiAssistedDraft(db, draftId, input.aiAssisted);
	const { fromAddr } = sender;
	const version = draftVersion({
		fromAddr,
		toAddr: input.to,
		ccAddr: input.cc,
		bccAddr: input.bcc,
		subject: input.subject,
		textBody: text,
		htmlBody: html,
	});
	return NextResponse.json({
		// Files of the original that are no longer stored, so the forward goes without them: the composer says which.
		draft: { id: draftId, version, attachments, ...(missing.length ? { missingAttachments: missing } : {}) },
	});
}
