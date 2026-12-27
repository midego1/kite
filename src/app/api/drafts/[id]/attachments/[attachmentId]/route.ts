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
 * Takes the removed file's pictures out of the stored HTML. The composer does so too and saves, but it may be closed
 * first, and a mail app that submits the draft sends its HTML as it is.
 */
async function dropPicturesOf(
	env: CloudflareEnv,
	draft: { id: string; htmlBody: string | null },
	removed: { contentId: string | null },
) {
	if (!draft.htmlBody || !removed.contentId) return;
	const kept = withoutRemovedPictures(draft.htmlBody, removed, await listMessageAttachments(env, draft.id));
	if (kept === draft.htmlBody) return;
	// Only over the HTML that was read: a save that came in meanwhile is newer, and the composer saves once more.
	await getDb(env)
		.update(messages)
		.set({ htmlBody: kept || null })
		.where(and(eq(messages.id, draft.id), eq(messages.htmlBody, draft.htmlBody)));
}

/** Drop one file from a draft, e.g. an attachment carried over by Forward the user does not want to send. */
export async function DELETE(request: Request, { params }: DraftAttachmentRouteParams) {
	const { id, attachmentId } = await params;
	const env = getEnv();
	const { user, error } = await requireSessionUser(env, request);
	if (error) return error;
	const db = getDb(env);
	const [draft] = await db.select().from(messages).where(eq(messages.id, id)).limit(1);

	if (!userOwnsDraft(draft, user.id)) {
		return NextResponse.json({ error: "Draft not found" }, { status: 404 });
	}

	const removed = await deleteMessageAttachment(env, id, attachmentId);
	if (!removed) {
		return NextResponse.json({ error: "Attachment not found" }, { status: 404 });
	}
	await dropPicturesOf(env, draft, removed);
	await db
		.update(agentDraftMetadata)
		.set({ revision: sql`${agentDraftMetadata.revision} + 1`, humanEditedAt: new Date() })
		.where(eq(agentDraftMetadata.draftId, id));
	return NextResponse.json({ ok: true });
}
