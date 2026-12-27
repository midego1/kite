import { NextResponse } from "next/server";
import { getEnv } from "@/lib/cloudflare";
import { requireSessionUser } from "@/lib/api/auth";
import { sendEmailSchema } from "@/lib/validators";
import { sendEmail } from "@/lib/email/send";
import { SuppressedRecipientError, suppressedRecipientBody } from "@/lib/email/suppression-utils";
import { parseSendRequest } from "./utils";
import { RequestBodyTooLargeError } from "@/lib/http/errors";
import { getSendErrorStatus } from "./error-utils";
import { getDb } from "@/db";
import { agentDraftMetadata, messages } from "@/db/schema";
import { eq } from "drizzle-orm";
import { loadMessageAttachmentContents } from "@/lib/email/attachments";
import { storedFileRefusal } from "@/lib/email/missing-attachment";
import { withoutNewBrokenPictures } from "@/lib/email/draft-pictures";
import { userOwnsDraft } from "@/app/api/drafts/utils";
import { isAiAssistedDraft, learnFromComposerSend } from "@/lib/agent/writing-style";
import { PAST_SCHEDULE_MESSAGE, isPastScheduledSend, resolveComposerSendTime } from "@/lib/email/undo-send-utils";

export async function POST(request: Request) {
	const env = getEnv();
	const { user, error } = await requireSessionUser(env, request);
	if (error) return error;
	let input;
	try {
		input = await parseSendRequest(request);
	} catch (error) {
		const status = error instanceof RequestBodyTooLargeError ? 413 : 400;
		return NextResponse.json({ error: "Invalid send request" }, { status });
	}
	const { attachments = [], draftId, aiAssisted, ...fields } = input;
	const parsed = sendEmailSchema.omit({ attachments: true }).safeParse(fields);
	if (!parsed.success) {
		return NextResponse.json({ error: parsed.error.flatten() }, { status: 400 });
	}
	if (isPastScheduledSend(parsed.data.scheduledAt)) {
		return NextResponse.json({ error: PAST_SCHEDULE_MESSAGE }, { status: 400 });
	}

	let html = parsed.data.html;

	// Files already stored on the draft (a forwarded message's attachments) ride
	// along with whatever the composer uploaded in this request.
	if (draftId) {
		const db = getDb(env);
		const [draft] = await db.select().from(messages).where(eq(messages.id, draftId)).limit(1);
		if (!userOwnsDraft(draft, user.id)) {
			return NextResponse.json({ error: "Draft not found" }, { status: 404 });
		}
		const [agent] = await db
			.select({ draftId: agentDraftMetadata.draftId })
			.from(agentDraftMetadata)
			.where(eq(agentDraftMetadata.draftId, draftId))
			.limit(1);
		if (agent) return NextResponse.json({ error: "Review and confirm this AI draft before sending" }, { status: 409 });
		try {
			const stored = await loadMessageAttachmentContents(env, draftId);
			attachments.push(...stored);
			// A picture whose file was removed meanwhile, in another tab say. The draft's files, as an autosave sees them.
			html = await withoutNewBrokenPictures(env, draft, html, stored);
		} catch (err) {
			// Nothing is sent and the draft stays: the composer shows which file to remove or attach again.
			const refusal = storedFileRefusal(err);
			if (refusal) return refusal;
			throw err;
		}
	}

	const timing = resolveComposerSendTime(parsed.data.scheduledAt, user.undoSendSeconds);
	try {
		const result = await sendEmail(env, {
			userId: user.id,
			...parsed.data,
			html,
			// The signed-in composer may send from the user's connected accounts (spec §7.3); nothing else may.
			connectedAccounts: true,
			scheduledAt: timing.scheduledAt,
			attachments,
			publicOrigin: new URL(request.url).origin,
		});
		// Only here, a send from the composer with a session, may the writing style profile learn; it never fails the send.
		await learnFromComposerSend(env, {
			messageId: result.messageId,
			userId: user.id,
			mailboxId: parsed.data.mailboxId,
			// The flag from this composer session, or a mark the draft got when Kite's text was saved into it earlier.
			aiAssisted:
				aiAssisted === true || aiAssisted === "true" || (!!draftId && (await isAiAssistedDraft(getDb(env), draftId))),
			html: parsed.data.html,
			text: parsed.data.text,
		});
		if (timing.undoUntil && result.scheduled) {
			return NextResponse.json({ messageId: result.messageId, undoUntil: timing.undoUntil });
		}
		return NextResponse.json(result);
	} catch (err) {
		// An address on the sender's bounce and complaint list: the composer asks and sends again with it confirmed.
		if (err instanceof SuppressedRecipientError)
			return NextResponse.json(suppressedRecipientBody(err), { status: 409 });
		const message = err instanceof Error ? err.message : "Send failed";
		return NextResponse.json({ error: message }, { status: getSendErrorStatus(message) });
	}
}
