import { NextResponse } from "next/server";
import { and, eq, isNull, sql } from "drizzle-orm";
import { getEnv } from "@/lib/cloudflare";
import { getDb } from "@/db";
import { agentDraftMetadata, messages } from "@/db/schema";
import { requireSessionUser } from "@/lib/api/auth";
import { deleteMessageAttachment, listMessageAttachments } from "@/lib/email/attachments";
import { loadMessageBodies } from "@/lib/email/bodies";
import { derivedTextBody, htmlBodyObjectKey } from "@/lib/email/bodies-utils";
import { withoutRemovedPictures } from "@/lib/email/inline-picture-utils";
import { userOwnsDraft } from "../../../utils";

type DraftAttachmentRouteParams = {
	params: Promise<{ id: string; attachmentId: string }>;
};

/** The row columns to update after a picture is taken out of an offloaded body. */
function offloadedUpdate(kept: string, ownText: string | null, storedText: string | null) {
	const encoder = new TextEncoder();
	const derivedText = derivedTextBody(kept);
	// A second try after the row was updated and the object write failed still sees the derived text in the row.
	const derived = ownText === null || storedText === derivedText;
	const textBody = derived ? derivedText : (ownText ?? storedText ?? "");
	const bodySize = (derived ? 0 : encoder.encode(textBody).byteLength) + encoder.encode(kept).byteLength;
	return derived
		? sql`${sql.identifier("text_body")} = ${textBody}, ${sql.identifier("body_size")} = ${bodySize}`
		: sql`${sql.identifier("body_size")} = ${bodySize}`;
}

/**
 * Takes the pictures of a file that is going, or gone, out of the stored HTML. The composer does so too and saves, but
 * it may be closed first, and a mail app that submits the draft sends its HTML as it is.
 */
async function dropPicturesOf(env: CloudflareEnv, draftId: string, removed: { id: string; contentId: string | null }) {
	if (!removed.contentId) return;
	const others = (await listMessageAttachments(env, draftId)).filter((file) => file.id !== removed.id);
	const db = getDb(env);
	const drafted = eq(messages.id, draftId);
	const [stored] = await db
		.select({ html: messages.htmlBody, text: messages.textBody })
		.from(messages)
		.where(drafted)
		.limit(1);
	if (!stored) return;
	if (stored.html === null) {
		for (let attempt = 0; attempt < 3; attempt += 1) {
			const [current] = await db
				.select({ text: messages.textBody })
				.from(messages)
				.where(and(drafted, eq(messages.status, "draft"), isNull(messages.htmlBody)))
				.limit(1);
			if (!current) return;
			// A large imported draft keeps its HTML in the Mail store; the row stays without one, as it was.
			const [draft] = await loadMessageBodies(env, [{ id: draftId, htmlBody: null, textBody: current.text }], {
				strict: true,
			});
			if (!draft.htmlBody) return;
			const kept = withoutRemovedPictures(draft.htmlBody, removed, others);
			// Only while the row still stands outside the database with the text that was read: a save that came in
			// meanwhile is newer. The row update comes first so a failed update leaves the stored HTML as it was for a
			// second try.
			const changed = await db.run(sql`
				update ${messages}
				set ${offloadedUpdate(kept, draft.textBody, current.text)}
				where ${and(
					eq(messages.id, draftId),
					isNull(messages.htmlBody),
					eq(messages.status, "draft"),
					sql`${messages.textBody} is ${current.text}`,
				)}
				returning ${sql.identifier("id")}
			`);
			if (!changed.results.length) continue;
			// Not every store has a conditional put (S3Bucket has no `onlyIf`), so the object write stays unconditional;
			// the row update above still applies only while the row is offloaded.
			if (kept !== draft.htmlBody)
				await env.BUCKET.put(htmlBodyObjectKey(draftId), kept, {
					httpMetadata: { contentType: "text/html; charset=utf-8" },
				});
			return;
		}
		throw new Error("The draft kept changing while a picture was taken out of it");
	}
	if (!stored.html) return;
	// Only over the HTML that was read: a save that comes in meanwhile is newer, so that one is read and cleaned.
	for (let attempt = 0; attempt < 3; attempt += 1) {
		const [draft] = await db.select({ html: messages.htmlBody }).from(messages).where(drafted).limit(1);
		if (!draft?.html) return;
		const kept = withoutRemovedPictures(draft.html, removed, others);
		if (kept === draft.html) return;
		const written = await db
			.update(messages)
			.set({ htmlBody: kept || null })
			.where(and(drafted, eq(messages.htmlBody, draft.html)))
			.returning({ id: messages.id });
		if (written.length) return;
	}
	throw new Error("The draft kept changing while a picture was taken out of it");
}

/**
 * The pictures before the file: should that fail, the file is still there and removing it again does both. Once more
 * after it, because a removal running beside this one may have taken the other file that answered them.
 */
async function removeDraftFile(env: CloudflareEnv, draftId: string, attachmentId: string) {
	const removed = (await listMessageAttachments(env, draftId)).find((file) => file.id === attachmentId);
	if (removed) await dropPicturesOf(env, draftId, removed);
	const deleted = await deleteMessageAttachment(env, draftId, attachmentId);
	if (removed && deleted) await dropPicturesOf(env, draftId, removed);
	return deleted;
}

/** Drop one file from a draft, e.g. an attachment carried over by Forward the user does not want to send. */
export async function DELETE(request: Request, { params }: DraftAttachmentRouteParams) {
	const { id, attachmentId } = await params;
	const env = getEnv();
	const { user, error } = await requireSessionUser(env, request);
	if (error) return error;
	const db = getDb(env);
	const owned = { userId: messages.userId, status: messages.status };
	const [draft] = await db.select(owned).from(messages).where(eq(messages.id, id)).limit(1);

	if (!userOwnsDraft(draft, user.id)) {
		return NextResponse.json({ error: "Draft not found" }, { status: 404 });
	}

	const removed = await removeDraftFile(env, id, attachmentId);
	if (!removed) {
		return NextResponse.json({ error: "Attachment not found" }, { status: 404 });
	}
	await db
		.update(agentDraftMetadata)
		.set({ revision: sql`${agentDraftMetadata.revision} + 1`, humanEditedAt: new Date() })
		.where(eq(agentDraftMetadata.draftId, id));
	return NextResponse.json({ ok: true });
}
