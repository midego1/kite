import { NextResponse } from "next/server";
import { markAiAssistedDraft } from "@/lib/agent/writing-style";
import { eq, sql } from "drizzle-orm";
import { getEnv } from "@/lib/cloudflare";
import { getDb } from "@/db";
import { agentDraftMetadata, messages } from "@/db/schema";
import { requireSessionUser } from "@/lib/api/auth";
import { buildSnippet } from "@/lib/email/parse";
import type { DraftRouteParams } from "./types";
import { selectDraftWithBody } from "./utils";
import { loadDraftBodies } from "../bodies";
import { canOffloadHtmlBodies, forgetOffloadedHtmlBody } from "@/lib/email/bodies";
import { draftSendableFields, getDraftSender, readDraftPayload, userOwnsDraft } from "../utils";
import { listMessageAttachments } from "@/lib/email/attachments";
import { withoutNewBrokenPictures } from "@/lib/email/draft-pictures";
import { deleteMessageWithObjects } from "@/lib/email/message-cleanup";
import { parseAgentScheduledAt } from "@/lib/agent/schedule";
import { draftSaveChangesPayload } from "@/lib/agent/approvals/snapshot-utils";

export async function GET(request: Request, { params }: DraftRouteParams) {
	const { id } = await params;
	const env = getEnv();
	const { user, error } = await requireSessionUser(env, request);
	if (error) return error;
	const db = getDb(env);
	const stored = await selectDraftWithBody(db, user.id, id);

	if (!stored) {
		return NextResponse.json({ error: "Draft not found" }, { status: 404 });
	}
	// The composer saves over what it opens, so it never gets the text of a formatted draft whose HTML may still come.
	const draft = await loadDraftBodies(env, [stored], { whole: true });
	if (draft instanceof Response) return draft;

	const attachments = await listMessageAttachments(env, id);
	const [agent] = await db.select().from(agentDraftMetadata).where(eq(agentDraftMetadata.draftId, id)).limit(1);
	return NextResponse.json({
		draft: {
			...draft[0],
			attachments,
			agent: agent
				? { revision: agent.revision, origin: agent.origin, scheduledAt: agent.scheduledAt?.toISOString() ?? null }
				: null,
		},
	});
}

export async function PATCH(request: Request, { params }: DraftRouteParams) {
	const { id } = await params;
	const env = getEnv();
	const { user, error } = await requireSessionUser(env, request);
	if (error) return error;
	const body = await readDraftPayload(request);
	if (body.response) return body.response;
	const { input } = body;
	const db = getDb(env);
	const [draft] = await db.select().from(messages).where(eq(messages.id, id)).limit(1);

	if (!userOwnsDraft(draft, user.id)) {
		return NextResponse.json({ error: "Draft not found" }, { status: 404 });
	}
	const [agent] = await db
		.select({ mailboxId: agentDraftMetadata.mailboxId, scheduledAt: agentDraftMetadata.scheduledAt })
		.from(agentDraftMetadata)
		.where(eq(agentDraftMetadata.draftId, id))
		.limit(1);
	if (agent && input.mailboxId !== agent.mailboxId) {
		return NextResponse.json({ error: "Agent draft mailbox cannot be changed" }, { status: 409 });
	}
	let scheduledAt: Date | null | undefined;
	if (agent && input.scheduledAt !== undefined) {
		try {
			scheduledAt = parseAgentScheduledAt(input.scheduledAt);
		} catch (error) {
			return NextResponse.json({ error: error instanceof Error ? error.message : "Invalid schedule" }, { status: 400 });
		}
	}
	const sender = await getDraftSender(env, user.id, input, { connectedAccounts: true });
	if ("error" in sender) {
		return NextResponse.json({ error: sender.error }, { status: 403 });
	}

	const next = draftSendableFields(sender, input);
	// A picture this save brings that has no file (removed meanwhile in another tab, say) is not stored.
	if (next.htmlBody)
		next.htmlBody =
			(await withoutNewBrokenPictures(env, draft, next.htmlBody, await listMessageAttachments(env, id))) || null;
	// An autosave of an untouched composer writes the same values; it must not count as an edit of an
	// assistant draft, or it invalidates the send review the user is looking at.
	if (agent && !draftSaveChangesPayload({ ...draft, scheduledAt: agent.scheduledAt }, { ...next, scheduledAt }))
		return NextResponse.json({ draft: { id } });
	const save = db
		.update(messages)
		.set({ ...next, snippet: buildSnippet(next.textBody, next.htmlBody) })
		.where(eq(messages.id, id));
	// A large imported draft has its HTML outside the row, which a save without HTML would otherwise bring back.
	const mayBeOutside = !draft.htmlBody || !next.htmlBody;
	if (mayBeOutside && (await canOffloadHtmlBodies(env))) await db.batch([save, forgetOffloadedHtmlBody(db, id)]);
	else await save;
	await markAiAssistedDraft(db, id, input.aiAssisted);
	if (agent)
		await db
			.update(agentDraftMetadata)
			.set({
				revision: sql`${agentDraftMetadata.revision} + 1`,
				humanEditedAt: new Date(),
				...(scheduledAt !== undefined ? { scheduledAt } : {}),
			})
			.where(eq(agentDraftMetadata.draftId, id));

	return NextResponse.json({ draft: { id } });
}

export async function DELETE(request: Request, { params }: DraftRouteParams) {
	const { id } = await params;
	const env = getEnv();
	const { user, error } = await requireSessionUser(env, request);
	if (error) return error;
	const db = getDb(env);
	const [draft] = await db.select().from(messages).where(eq(messages.id, id)).limit(1);

	if (!userOwnsDraft(draft, user.id)) {
		return NextResponse.json({ error: "Draft not found" }, { status: 404 });
	}

	await deleteMessageWithObjects(env, db, id, draft.rawR2Key);
	return NextResponse.json({ ok: true });
}
