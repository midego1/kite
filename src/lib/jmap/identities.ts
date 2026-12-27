import { and, eq } from "drizzle-orm";
import { agentDraftMetadata, messages } from "@/db/schema";
import { sendEmail } from "@/lib/email/send";
import { SuppressedRecipientError } from "@/lib/email/suppression-utils";
import { loadMessageAttachmentContents } from "@/lib/email/attachments";
import { withoutUnansweredPictures } from "@/lib/email/inline-picture-utils";
import { deleteMessageWithObjects } from "@/lib/email/message-cleanup";
import { listSendIdentities } from "@/lib/external-accounts/identities";
import { jmapSendsAsConnected } from "./app-scope-utils";
import { submissionConfirmedSuppressed } from "./compose-utils";
import { decodeIdentityId, identityId } from "./ids";
import { listJmapMailboxes, listSendableAddresses } from "./access";
import { currentEmailState, getEmailState, stateAfterWrites } from "./state";
import { JmapError, invalidArguments } from "./errors";
import { identityDigest, maxChangesArgument } from "./changes-utils";
import { trackWrite } from "./changes";
import type { JmapContext, JmapMethodHandler } from "./types";

const identityObject = (mailboxId: string, address: string, name: string) => ({
	id: identityId(mailboxId, address),
	name,
	email: address,
	replyTo: null,
	bcc: null,
	textSignature: "",
	htmlSignature: "",
	mayDelete: false,
});

/**
 * One Identity per address the account may send from. An app token with `mail:send` also gets the user's own
 * connected accounts that can send right now, under the mailbox they deliver into (decision 8 of the macOS plan);
 * keys and app passwords never do, as `getAuthorizedSenderAddress` would refuse them.
 */
export async function buildIdentities(ctx: JmapContext) {
	const list: Array<Record<string, unknown>> = [];
	const connected = jmapSendsAsConnected(ctx.auth) ? await listSendIdentities(ctx.env, ctx.auth.userId) : null;
	for (const mailbox of await listJmapMailboxes(ctx)) {
		if (mailbox.permission === "read_only") continue;
		const addresses = await listSendableAddresses(ctx, mailbox);
		for (const address of addresses) list.push(identityObject(mailbox.id, address, mailbox.displayName ?? ""));
		for (const identity of connected?.get(mailbox.id) ?? []) {
			const address = identity.address.toLowerCase();
			if (!identity.available || addresses.includes(address)) continue;
			list.push(identityObject(mailbox.id, address, identity.displayName ?? ""));
		}
	}
	return list;
}

export const identityGet: JmapMethodHandler = async (ctx, args) => {
	const all = await buildIdentities(ctx);
	const ids = args.ids as string[] | null | undefined;
	const list = ids ? all.filter((item) => ids.includes(item.id as string)) : all;
	const found = new Set(list.map((item) => item.id as string));
	return {
		accountId: ctx.accountId,
		state: await identityDigest(all),
		list,
		notFound: ids ? ids.filter((id) => !found.has(id)) : [],
	};
};

/**
 * Identity/changes. Identities come from mailboxes, their aliases, the owner's domains, sharing and connected accounts,
 * so no log keeps them: the state is a digest of the whole list, which is short. An unchanged state answers no
 * changes; a changed one `cannotCalculateChanges`, and the client reads the list again with Identity/get.
 */
export const identityChanges: JmapMethodHandler = async (ctx, args) => {
	if (typeof args.sinceState !== "string") throw invalidArguments("sinceState is required");
	if (maxChangesArgument(args.maxChanges) === null) throw invalidArguments("maxChanges must be a positive integer");
	const state = await identityDigest(await buildIdentities(ctx));
	if (args.sinceState !== state)
		return { type: "cannotCalculateChanges", description: "The identities changed; run Identity/get again." };
	return {
		accountId: ctx.accountId,
		oldState: state,
		newState: state,
		hasMoreChanges: false,
		created: [],
		updated: [],
		destroyed: [],
	};
};

export const identitySet: JmapMethodHandler = async (ctx, args) => {
	const state = await identityDigest(await buildIdentities(ctx));
	return {
		accountId: ctx.accountId,
		oldState: state,
		newState: state,
		created: {},
		updated: {},
		destroyed: [],
		notCreated: Object.fromEntries(Object.keys((args.create ?? {}) as object).map((id) => [id, { type: "forbidden" }])),
		notUpdated: Object.fromEntries(Object.keys((args.update ?? {}) as object).map((id) => [id, { type: "forbidden" }])),
		notDestroyed: Object.fromEntries(((args.destroy ?? []) as string[]).map((id) => [id, { type: "forbidden" }])),
	};
};

/**
 * The key user's own draft in the identity's mailbox, or the SetError to answer: another account's message is
 * `invalidProperties`, and an AI draft is `forbidden` until it is reviewed in Kite, as /api/send enforces
 * (upstream Mailflare #225).
 */
async function loadSubmittableDraft(ctx: JmapContext, emailId: string, mailboxId: string) {
	const [draft] = await ctx.db
		.select()
		.from(messages)
		.where(and(eq(messages.id, emailId), eq(messages.status, "draft")))
		.limit(1);
	if (!draft || draft.userId !== ctx.auth.userId || draft.mailboxId !== mailboxId)
		return {
			error: { type: "invalidProperties", properties: ["emailId"], description: "Not a draft of this account" },
		} as const;
	const [agentDraft] = await ctx.db
		.select({ draftId: agentDraftMetadata.draftId })
		.from(agentDraftMetadata)
		.where(eq(agentDraftMetadata.draftId, draft.id))
		.limit(1);
	if (agentDraft)
		return {
			error: { type: "forbidden", description: "Review and confirm this AI draft in Kite before sending" },
		} as const;
	return { draft } as const;
}

/**
 * EmailSubmission/set: send a draft. Kite's send writes a fresh Sent row,
 * so the draft is removed afterwards and the submission id is the sent
 * message's id; onSuccessDestroyEmail / onSuccessUpdateEmail are honoured
 * by reporting the draft as destroyed.
 */
export const emailSubmissionSet: JmapMethodHandler = async (ctx, args) => {
	const oldState = await currentEmailState(ctx);
	const created: Record<string, unknown> = {};
	const notCreated: Record<string, unknown> = {};
	const destroyedEmails: string[] = [];

	for (const [creationId, value] of Object.entries((args.create ?? {}) as Record<string, Record<string, unknown>>)) {
		const emailId = ctx.createdIds[String(value.emailId).replace(/^#/, "")] ?? String(value.emailId ?? "");
		const identity = typeof value.identityId === "string" ? decodeIdentityId(value.identityId) : null;
		const accessible = await listJmapMailboxes(ctx);
		if (
			!identity ||
			!accessible.some((mailbox) => mailbox.id === identity.mailboxId && mailbox.permission !== "read_only")
		) {
			notCreated[creationId] = { type: "invalidProperties", properties: ["identityId"] };
			continue;
		}
		const submittable = await loadSubmittableDraft(ctx, emailId, identity.mailboxId);
		if ("error" in submittable) {
			notCreated[creationId] = submittable.error;
			continue;
		}
		const { draft } = submittable;
		try {
			const attachments = await loadMessageAttachmentContents(ctx.env, draft.id);
			const result = await trackWrite(ctx, () =>
				sendEmail(ctx.env, {
					userId: ctx.auth.userId,
					from: identity.address,
					to: draft.toAddr,
					cc: draft.ccAddr ?? undefined,
					bcc: draft.bccAddr ?? undefined,
					subject: draft.subject ?? "(no subject)",
					text: draft.textBody ?? undefined,
					// A draft saved in the web composer can name a picture it does not hold.
					html: draft.htmlBody ? withoutUnansweredPictures(draft.htmlBody, attachments) : undefined,
					inReplyTo: draft.inReplyTo,
					references: draft.references,
					threadId: draft.threadId,
					mailboxId: identity.mailboxId,
					attachments,
					publicOrigin: ctx.origin,
					// Only an app token with `mail:send` may send from a connected account (decision 8 of the macOS plan).
					connectedAccounts: jmapSendsAsConnected(ctx.auth),
					// The listed recipients the person confirmed, as the web composer's send does.
					confirmedSuppressed: submissionConfirmedSuppressed(value.confirmedSuppressed),
				}),
			);
			// Only a draft whose row is gone is reported destroyed (RFC 8621 §7.5's implicit Email/set); a cleanup that
			// failed, or failed after the row (its objects), is only logged.
			if (await removeSubmittedDraft(ctx, draft)) destroyedEmails.push(draft.id);
			ctx.createdIds[creationId] = result.messageId;
			created[creationId] = {
				id: result.messageId,
				identityId: value.identityId,
				emailId: result.messageId,
				threadId: draft.threadId ?? result.messageId,
				envelope: null,
				sendAt: new Date().toISOString(),
				undoStatus: "final",
				deliveryStatus: null,
				dsnBlobIds: [],
				mdnBlobIds: [],
			};
		} catch (error) {
			// RFC 8621 §7.5: recipients the server will not send to; here, addresses on the bounce and complaint list.
			notCreated[creationId] =
				error instanceof SuppressedRecipientError
					? { type: "invalidRecipients", invalidRecipients: error.addresses, description: error.message }
					: { type: "forbidden", description: error instanceof Error ? error.message : "Send failed" };
		}
	}

	return {
		accountId: ctx.accountId,
		oldState,
		// The sent messages and the drafts they came from; the implicit Email/set the processor adds answers these states.
		newState: await stateAfterWrites(ctx, oldState, [
			...Object.values(created).map((item) => `email:${(item as { id: string }).id}`),
			...destroyedEmails.map((id) => `email:${id}`),
		]),
		created,
		updated: {},
		destroyed: [],
		notCreated,
		notUpdated: Object.fromEntries(Object.keys((args.update ?? {}) as object).map((id) => [id, { type: "forbidden" }])),
		notDestroyed: Object.fromEntries(((args.destroy ?? []) as string[]).map((id) => [id, { type: "forbidden" }])),
		// Surfaced so the processor can append the implicit Email/set response.
		__destroyedEmails: destroyedEmails,
	};
};

export const emailSubmissionGet: JmapMethodHandler = async (ctx, args) => ({
	accountId: ctx.accountId,
	state: await getEmailState(ctx),
	list: [],
	notFound: ((args.ids ?? []) as string[]) ?? [],
});
export const emailSubmissionQuery: JmapMethodHandler = async (ctx) => ({
	accountId: ctx.accountId,
	queryState: await getEmailState(ctx),
	canCalculateChanges: false,
	position: 0,
	ids: [],
	total: 0,
});
export const emailSubmissionChanges: JmapMethodHandler = async () => ({ type: "cannotCalculateChanges" });

export { JmapError };

/**
 * Deletes a sent draft with its objects; true once its row is gone. Sending is irreversible, so a failed cleanup must
 * not invite a retry that could deliver the same message twice: it is logged, never thrown.
 */
async function removeSubmittedDraft(
	ctx: JmapContext,
	draft: { id: string; rawR2Key: string | null },
): Promise<boolean> {
	try {
		await trackWrite(ctx, () => deleteMessageWithObjects(ctx.env, ctx.db, draft.id, draft.rawR2Key));
		return true;
	} catch (error) {
		console.error(`Failed to clean up submitted draft ${draft.id}`, error);
		try {
			const [left] = await ctx.db.select({ id: messages.id }).from(messages).where(eq(messages.id, draft.id)).limit(1);
			return !left;
		} catch {
			return false;
		}
	}
}
