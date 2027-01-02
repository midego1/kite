import { and, eq, gte, lt } from "drizzle-orm";
import { agentDraftMetadata, messages } from "@/db/schema";
import { listMessageAttachments, loadMessageAttachmentContents } from "@/lib/email/attachments";
import type { AttachmentContent } from "@/lib/email/attachment-types";
import { loadMessageBody, offloadedBodies } from "@/lib/email/bodies";
import { MissingAttachmentError } from "@/lib/email/missing-attachment";
import { SuppressedRecipientError } from "@/lib/email/suppression-utils";
import {
	ObjectRefusedError,
	ObjectUnreadableError,
	reachStore,
	StorageOutOfReachError,
} from "@/lib/storage/out-of-reach";
import { withinTime } from "@/lib/storage/time-limit-utils";
import { LIMITS } from "./constants";
import { isRowTooBig } from "./draft-fields";
import type { JmapContext, JmapSetError } from "./types";

type DraftRow = typeof messages.$inferSelect;

/** A draft with what is not in its row, and the id for the message it is sent as. */
type Submission = { draft: DraftRow; html: string | null; attachments: AttachmentContent[]; messageId: string };

/** How long a submission waits for the draft's HTML, so a store that hangs gives the app an answer and not silence. */
const BODY_WITHIN_MS = 20_000;

/** A submission that is refused before anything is sent, with the SetError that says why. */
class SubmissionRefusedError extends Error {
	constructor(readonly setError: JmapSetError) {
		super(setError.description ?? setError.type);
		this.name = "SubmissionRefusedError";
	}
}

const ALREADY_SENT = "This draft is being sent already, or was sent. Look in Sent before you send it again.";

const refused = (description: string) => new SubmissionRefusedError({ type: "forbidden", description });

/**
 * The key user's own draft in the identity's mailbox. Another account's message is `invalidProperties`, and an AI draft
 * is `forbidden` until it is reviewed in Kite, as /api/send enforces (upstream Mailflare #225).
 */
async function submittableDraft(ctx: JmapContext, emailId: string, mailboxId: string): Promise<DraftRow> {
	const [draft] = await ctx.db
		.select()
		.from(messages)
		.where(and(eq(messages.id, emailId), eq(messages.status, "draft")))
		.limit(1);
	if (!draft || draft.userId !== ctx.auth.userId || draft.mailboxId !== mailboxId)
		throw new SubmissionRefusedError({
			type: "invalidProperties",
			properties: ["emailId"],
			description: "Not a draft of this account",
		});
	const [agentDraft] = await ctx.db
		.select({ draftId: agentDraftMetadata.draftId })
		.from(agentDraftMetadata)
		.where(eq(agentDraftMetadata.draftId, draft.id))
		.limit(1);
	if (agentDraft) throw refused("Review and confirm this AI draft in Kite before sending");
	return draft;
}

/**
 * The draft's HTML, from the row or the Mail store. One that cannot be read stops the send: the text the row keeps for
 * search is never sent as if it were the whole mail.
 */
async function draftHtml(ctx: JmapContext, draft: DraftRow): Promise<string | null> {
	let lasting: boolean | null = null;
	const { htmlBody } = await reachStore(() =>
		withinTime(BODY_WITHIN_MS, () =>
			loadMessageBody(ctx.env, draft, { strict: true, onTextOnly: (_id, _why, forGood) => (lasting = forGood) }),
		),
	);
	if (lasting === false) throw new StorageOutOfReachError();
	if (lasting)
		throw refused(
			"The message was not sent: its formatting can no longer be read. Open the draft in Kite to see what is left of it.",
		);
	return htmlBody;
}

const sentRowPrefix = (draftId: string) => `${draftId}-s`;

/**
 * The id for the message this submission stores, made from the draft's and the number of the try. Two submissions of one
 * draft at the same time (an app that asked again while the first still waited for the storage) want the same id, and
 * the database takes only one of them. A try that failed or was taken back to Drafts leaves the next number free.
 */
async function nextSentId(ctx: JmapContext, draftId: string): Promise<string> {
	const prefix = sentRowPrefix(draftId);
	const rows = await ctx.db
		.select({ id: messages.id, status: messages.status })
		.from(messages)
		.where(and(gte(messages.id, prefix), lt(messages.id, `${draftId}-t`)));
	const tries = rows.flatMap(({ id, status }) => {
		const number = id.slice(prefix.length);
		return /^\d+$/.test(number) ? [{ number: Number(number), status }] : [];
	});
	if (tries.some(({ status }) => status !== "failed" && status !== "draft")) throw refused(ALREADY_SENT);
	return `${prefix}${Math.max(0, ...tries.map(({ number }) => number)) + 1}`;
}

/** What a send takes from the draft and which files it has; the reads before it can take long, and the draft may be edited meanwhile. */
async function sentParts(ctx: JmapContext, draft: DraftRow): Promise<string> {
	const files = await listMessageAttachments(ctx.env, draft.id);
	// A save that takes only the HTML away changes nothing else in the row than where the HTML is, and removing a picture
	// from HTML that stays there may change only its size.
	const htmlOutside = await offloadedBodies(ctx.env, [draft.id]);
	return JSON.stringify([
		draft.toAddr,
		draft.ccAddr,
		draft.bccAddr,
		draft.subject,
		draft.textBody,
		draft.htmlBody,
		htmlOutside,
		draft.inReplyTo,
		draft.references,
		draft.threadId,
		files.map(({ id }) => id).toSorted(),
	]);
}

/**
 * A draft with all it takes to send it, or an error that `submissionFailure` answers and nothing is sent. The row is
 * read again once its HTML and files are in: a draft that was deleted, sent or changed meanwhile is not sent.
 */
export async function loadSubmission(ctx: JmapContext, emailId: string, mailboxId: string): Promise<Submission> {
	try {
		return await readSubmission(ctx, emailId, mailboxId);
	} catch (error) {
		if (KNOWN_ERRORS.some((known) => error instanceof known)) throw error;
		// A database error's message carries the SQL and its bound values.
		console.error("JMAP EmailSubmission/set could not read the draft", error);
		throw new SubmissionRefusedError({
			type: "serverFail",
			description: "The message was not sent: the draft could not be read",
		});
	}
}

/** The errors of reading a draft that say in plain words what is wrong. */
const KNOWN_ERRORS = [SubmissionRefusedError, StorageOutOfReachError, ObjectUnreadableError, MissingAttachmentError];

async function readSubmission(ctx: JmapContext, emailId: string, mailboxId: string): Promise<Submission> {
	const draft = await submittableDraft(ctx, emailId, mailboxId);
	const before = await sentParts(ctx, draft);
	const html = await draftHtml(ctx, draft);
	const attachments = await loadMessageAttachmentContents(ctx.env, draft.id);
	const messageId = await nextSentId(ctx, draft.id);
	if ((await sentParts(ctx, await submittableDraft(ctx, emailId, mailboxId))) !== before)
		throw refused("The draft was changed while it was being sent, so it was not sent. Send it again.");
	return { draft, html, attachments, messageId };
}

/**
 * The SetError of a submission that failed. Storage that does not hand over the HTML or a file now is
 * `serverUnavailable` (RFC 8620 §3.6.2: trying again later may work), for this submission only: as an error of the
 * method it would hide what the same call did send, and an app that repeats the call would send that twice.
 */
export function submissionFailure(error: unknown): JmapSetError & { invalidRecipients?: string[]; maxSize?: number } {
	if (error instanceof SubmissionRefusedError) return error.setError;
	// RFC 8621 §7.5: recipients the server will not send to; here, addresses on the bounce and complaint list.
	if (error instanceof SuppressedRecipientError)
		return { type: "invalidRecipients", invalidRecipients: error.addresses, description: error.message };
	const passing =
		error instanceof StorageOutOfReachError ||
		(error instanceof ObjectUnreadableError && !(error instanceof ObjectRefusedError));
	if (passing)
		return {
			type: "serverUnavailable",
			description: "The message was not sent: the mail storage cannot be reached right now. Try again in a moment.",
		};
	if (isRowTooBig(error))
		return {
			type: "tooLarge",
			// RFC 8621 §7.5 requires it with this error.
			maxSize: LIMITS.maxSizeStoredMessage,
			description: "The message was not sent: it is larger than the database can hold",
		};
	// Another submission of this draft stored its message first (`nextSentId`).
	if (/UNIQUE constraint failed: messages\.id/i.test(`${error} ${(error as Error | null)?.cause ?? ""}`))
		return { type: "forbidden", description: ALREADY_SENT };
	return { type: "forbidden", description: error instanceof Error ? error.message : "Send failed" };
}
