import { NextResponse } from "next/server";
import { and, eq, sql } from "drizzle-orm";
import { getEnv } from "@/lib/cloudflare";
import { getDb } from "@/db";
import { agentDraftMetadata, messages } from "@/db/schema";
import { requireSessionUser } from "@/lib/api/auth";
import { deleteMessageAttachment, listMessageAttachments } from "@/lib/email/attachments";
import { withoutRemovedPictures } from "@/lib/email/inline-picture-utils";
import { userOwnsDraft } from "../../../utils";

type DraftAttachmentRouteParams = {
	params: Promise<{ id: string; attachmentId: string }>;
};

/**
 * Takes the pictures of the file being removed out of the stored HTML. The composer does so too and saves, but it may
 * be closed first, and a mail app that submits the draft sends its HTML as it is.
 */
async function dropPicturesOf(env: CloudflareEnv, draftId: string, removedId: string) {
	const files = await listMessageAttachments(env, draftId);
	const removed = files.find((file) => file.id === removedId);
	if (!removed?.contentId) return;
	const others = files.filter((file) => file !== removed);
	const db = getDb(env);
	const drafted = eq(messages.id, draftId);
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
}

/** The pictures before the file: should that fail, the file is still there and removing it again does both. */
async function removeDraftFile(env: CloudflareEnv, draftId: string, attachmentId: string) {
	await dropPicturesOf(env, draftId, attachmentId);
	return deleteMessageAttachment(env, draftId, attachmentId);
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
