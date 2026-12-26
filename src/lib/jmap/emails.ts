import { and, asc, count, desc, eq, inArray, ne, sql } from "drizzle-orm";
import { inJsonArray, queryInChunks } from "@/db/chunk-utils";
import { messages } from "@/db/schema";
import { newId } from "@/lib/ids";
import { buildSnippet, parseRawMime } from "@/lib/email/parse";
import { getAuthorizedSenderAddress } from "@/lib/email/sender";
import { SenderRefusedError } from "@/lib/email/sender-errors";
import { replyThreadId, resolveThreadId } from "@/lib/email/threading";
import { validateAttachments } from "@/lib/email/attachments";
import { attachFiles } from "@/lib/email/message-files";
import { canOffloadHtmlBodies, loadMessageBodies } from "@/lib/email/bodies";
import { SCREENING_STATUS } from "@/lib/screener/screener-utils";
import { visibleDraftsCondition } from "@/lib/messages/mailbox-scope";
import { messageColumnsWithoutBodies, withStoredBodies } from "@/lib/messages/body-batches";
import { emailSetGate, jmapSender } from "./app-scope-utils";
import { LIMITS } from "./constants";
import { JmapError, invalidArguments, unsupportedFilter } from "./errors";
import { decodeBlobId } from "./ids";
import { buildEmailObject, loadAttachmentsByMessage, resolveHeaderProperty } from "./email-objects";
import { importFlags, parsedDraftFrom, parseReceivedAt, resolveDraftsMailbox } from "./email-import-utils";
import { draftHeaders } from "./compose-utils";
import { draftContent } from "./draft-body-utils";
import { createFailure, draftFields } from "./draft-fields";
import { resolveDraftFiles, storeDraft } from "./draft-files";
import { readHeaderForms } from "./header-forms";
import { filterToSql, mailboxRefCondition, sortToSql } from "./email-query";
import { integerArgument, queryEmailPage } from "./email-query-page";
import { inJmapEmailScope, type JmapEmailScope } from "./email-scope-utils";
import { currentEmailState, getEmailState, stateAfterWrites } from "./state";
import { mailEmailChanges, mailThreadChanges, trackStatement, trackWrite } from "./changes";
import { kiteEmailValues } from "./kite";
import { KITE_EMAIL_PROPERTIES, kiteFilterKey, mentionsScreening, requestedKiteProperties } from "./kite-utils";
import { listAccessibleMailboxIdSet, listJmapMailboxes } from "./access";
import { emailWriteAccess } from "./email-access";
import { refuseFixedProperties } from "./email-fixed";
import { planEmailUpdate } from "./email-update";
import { destroyEmails, recordEmailUpdate } from "./email-destroy";
import { deleteUpload, rawDraftKey, readUpload, storeRawDraftMime } from "./blobs";
import type { Comparator, DraftRow, Filter, JmapContext, JmapMethodHandler, JmapSetError } from "./types";

type MessageRow = typeof messages.$inferSelect;

/** Email properties built from the bodies; anything else reads only the row, so offloaded HTML is not fetched. */
const BODY_PROPERTIES = new Set(["size", "bodyStructure", "bodyValues", "textBody", "htmlBody"]);

/** The insert of a draft, run with those of its files. Drafts are outbound mail that has not been sent. */
function draftInsert(ctx: JmapContext, id: string, row: DraftRow) {
	return ctx.db.insert(messages).values({
		id,
		userId: ctx.auth.userId,
		mailboxId: row.mailboxId,
		direction: "outbound",
		fromAddr: row.fromAddr,
		toAddr: row.toAddr,
		ccAddr: row.ccAddr,
		bccAddr: row.bccAddr,
		subject: row.subject,
		snippet: buildSnippet(row.textBody, row.htmlBody),
		textBody: row.textBody,
		htmlBody: row.htmlBody,
		status: "draft",
		read: row.read ?? true,
		starred: row.starred ?? false,
		inReplyTo: row.inReplyTo,
		references: row.references,
		threadId: row.threadId ?? null,
		providerMessageId: row.providerMessageId ?? null,
		rawR2Key: row.rawR2Key ?? null,
		...(row.createdAt ? { createdAt: row.createdAt } : {}),
	});
}

/** The sender of a new draft, or its refusal. Any other error is the server's own: its message may carry SQL. */
async function draftSender(
	ctx: JmapContext,
	from: string,
	mailboxId: string,
): Promise<{ sender: { fromAddr: string; mailboxId: string } } | { error: JmapSetError }> {
	try {
		return { sender: await getAuthorizedSenderAddress(ctx.env, jmapSender(ctx.auth, from, mailboxId)) };
	} catch (error) {
		if (!(error instanceof SenderRefusedError)) throw error;
		return { error: { type: "forbidden", description: error.message } };
	}
}

/**
 * A draft just stored, as the answer describes it; null when it cannot be read back. It exists all the same, so the
 * caller answers its id: as a failure, a client would make it again.
 */
async function readStoredDraft(ctx: JmapContext, id: string, withFiles: boolean) {
	try {
		const [row] = await loadMessages(ctx, [id]);
		if (!row) return null;
		const files = withFiles ? (await loadAttachmentsByMessage(ctx, [id])).get(id) : undefined;
		return buildEmailObject(row, files ?? [], { fetchBodies: false, maxBodyValueBytes: 0 });
	} catch (error) {
		console.error(`The new draft ${id} could not be read back`, error);
		return null;
	}
}

async function scope(ctx: JmapContext, options: { held?: boolean } = {}) {
	const ids = Array.from(await listAccessibleMailboxIdSet(ctx));
	return {
		ids,
		// One JSON parameter however many mailboxes the user reads, so the id batches keep the rest of D1's cap.
		// Mail held in the Screener is invisible to JMAP until its sender is approved (unless `held`: a request naming
		// urn:kite:app), and another user's draft always: drafts are private to their author, so each sees only their
		// own in Drafts.
		condition: and(
			options.held ? undefined : ne(messages.status, SCREENING_STATUS),
			visibleDraftsCondition(ctx.auth.userId),
			ids.length
				? inJsonArray(messages.mailboxId, ids)
				: ctx.auth.mailboxIds
					? sql`1 = 0`
					: eq(messages.userId, ctx.auth.userId),
		)!,
	};
}

/** Each requested id that matched nothing, once, however often the request repeated it. */
function notFoundIds(requested: string[], found: { has(id: string): boolean }): string[] {
	return [...new Set(requested)].filter((id) => !found.has(id));
}

export async function loadMessages(ctx: JmapContext, ids: string[]): Promise<MessageRow[]> {
	if (ids.length === 0) return [];
	const { ids: mailboxIds } = await scope(ctx);
	const allowed: JmapEmailScope = {
		viewerId: ctx.auth.userId,
		mailboxIds: new Set(mailboxIds),
		ownMailOnly: !ctx.auth.mailboxIds,
		held: !!ctx.kite,
	};
	// By primary key alone, then the same scope in code (`inJmapEmailScope`), so the lookup never walks a mailbox.
	const read = await queryInChunks(ids, (chunk) =>
		ctx.db.select(messageColumnsWithoutBodies).from(messages).where(inArray(messages.id, chunk)),
	);
	const listed = read.filter((row) => inJmapEmailScope(row, allowed));
	// Read the bodies in bounded batches: 200 ids of large mail would pass D1's 50 MB result limit in one go.
	return withStoredBodies(ctx.db, listed);
}

export const emailGet: JmapMethodHandler = async (ctx, args) => {
	const ids = args.ids as string[] | null | undefined;
	if (!ids) throw new JmapError("requestTooLarge", "Email/get needs an explicit list of ids");
	if (ids.length > LIMITS.maxObjectsInGet) throw new JmapError("requestTooLarge");
	const properties = args.properties as string[] | null | undefined;
	if (properties?.includes("smimeStatus")) throw invalidArguments("Email/get does not support smimeStatus");
	const fetchBodies = !!(args.fetchTextBodyValues || args.fetchHTMLBodyValues || args.fetchAllBodyValues);
	const maxBodyValueBytes = Number(args.maxBodyValueBytes ?? 0);

	// The state before the data: a change while reading is then reported again rather than skipped.
	const state = await getEmailState(ctx);
	const stored = await loadMessages(ctx, ids);
	const rows =
		fetchBodies || !properties || properties.some((key) => BODY_PROPERTIES.has(key))
			? await loadMessageBodies(ctx.env, stored)
			: stored;
	const attachments = await loadAttachmentsByMessage(
		ctx,
		rows.map((row) => row.id),
	);
	// urn:kite:app properties, each only when asked for by name.
	const wanted = requestedKiteProperties(KITE_EMAIL_PROPERTIES, properties, !!ctx.kite);
	const kite = await kiteEmailValues(ctx, rows, attachments, wanted, wanted.size ? await listJmapMailboxes(ctx) : []);
	const found = new Set<string>();
	const list = rows.map((row) => {
		found.add(row.id);
		const full = buildEmailObject(row, attachments.get(row.id) ?? [], { fetchBodies, maxBodyValueBytes });
		if (!properties) return full;
		const picked: Record<string, unknown> = { id: row.id };
		const extra = kite.get(row.id) ?? {};
		for (const key of properties) {
			if (key.startsWith("header:")) picked[key] = resolveHeaderProperty(row, key);
			else if (key in full) picked[key] = (full as Record<string, unknown>)[key];
			else if (Object.hasOwn(extra, key)) picked[key] = extra[key];
		}
		return picked;
	});
	return {
		accountId: ctx.accountId,
		state,
		list,
		notFound: notFoundIds(ids, found),
	};
};

export const emailQuery: JmapMethodHandler = async (ctx, args) => {
	// The state before the data, as Email/get reads it: a change while reading is then reported, never skipped.
	const queryState = await getEmailState(ctx);
	const requested = args.filter as Filter | null | undefined;
	const kiteKey = ctx.kite ? null : kiteFilterKey(requested);
	if (kiteKey) throw unsupportedFilter(`${kiteKey} needs urn:kite:app`);
	// Held mail is read only by a query that asks about it (`kite:screening`), which then decides.
	const { ids: accessibleIds, condition } = await scope(ctx, { held: mentionsScreening(requested) });
	const sizing = { bodySizeColumn: await canOffloadHtmlBodies(ctx.env) };
	const filter = filterToSql(requested, new Set(accessibleIds), sizing);
	const where = filter ? and(condition, filter)! : condition;
	const order = sortToSql(args.sort as Comparator[] | null | undefined, sizing);
	const page = await queryEmailPage(ctx, {
		where,
		order,
		collapseThreads: !!args.collapseThreads,
		limit: Math.min(integerArgument(args, "limit", LIMITS.maxQueryLimit, 0), LIMITS.maxQueryLimit),
		position: integerArgument(args, "position", 0),
		anchor: args.anchor ? String(args.anchor) : undefined,
		anchorOffset: integerArgument(args, "anchorOffset", 0),
		calculateTotal: !!args.calculateTotal,
	});
	if (!page.found) return { type: "anchorNotFound" };

	return {
		accountId: ctx.accountId,
		queryState,
		canCalculateChanges: false,
		position: page.position,
		ids: page.ids,
		...(page.total === undefined ? {} : { total: page.total }),
	};
};

export const emailChanges: JmapMethodHandler = mailEmailChanges;

export const emailQueryChanges: JmapMethodHandler = async () => {
	return { type: "cannotCalculateChanges" };
};

/** Drafts are the only thing a client creates; everything else is a flag or a move. */
async function createDraft(
	ctx: JmapContext,
	sent: Record<string, unknown>,
	accessible: Set<string>,
): Promise<{ id: string } | { error: JmapSetError }> {
	const forms = readHeaderForms(sent);
	if ("error" in forms) return forms;
	const { value, refusal } = forms;
	const target = resolveDraftsMailbox(value.mailboxIds, accessible);
	if ("error" in target) return target;
	const fields = draftFields(value);
	if ("error" in fields) return refusal(fields.error);
	const headers = draftHeaders(value, { strict: !!ctx.auth.app });
	if ("error" in headers) return refusal(headers.error);
	const content = draftContent(value);
	if ("error" in content) return content;
	const allowed = await draftSender(ctx, fields.from, target.mailboxId);
	if ("error" in allowed) return allowed;
	const { sender } = allowed;
	const resolved = await resolveDraftFiles(ctx, content);
	if ("error" in resolved) return resolved;
	const id = newId("msg");
	const insert = draftInsert(ctx, id, {
		mailboxId: sender.mailboxId,
		fromAddr: sender.fromAddr,
		toAddr: fields.to,
		ccAddr: fields.cc || null,
		bccAddr: fields.bcc || null,
		subject: fields.subject,
		starred: fields.starred,
		textBody: content.text,
		htmlBody: content.html,
		inReplyTo: headers.inReplyTo,
		references: headers.references.join(" ") || null,
		providerMessageId: headers.messageId,
		threadId: await replyThreadId(ctx.db, { mailboxId: sender.mailboxId, ...headers }),
	});
	return storeDraft(ctx, { id, insert }, resolved.files);
}

export const emailSet: JmapMethodHandler = async (ctx, args) => {
	const oldState = await currentEmailState(ctx);
	if (args.ifInState && args.ifInState !== oldState) return { type: "stateMismatch" };
	const accessible = await listAccessibleMailboxIdSet(ctx);
	const { writable, canChange } = emailWriteAccess(await listJmapMailboxes(ctx), ctx.auth.userId);
	// Maps, so that a creation id such as `__proto__` is still answered, and still counts as a refusal.
	const created = new Map<string, { id: string }>();
	const refused = new Map<string, unknown>();
	const updated: Record<string, null> = {};
	const notUpdated: Record<string, unknown> = {};
	// An app token writes drafts with `mail:send` and moves, flags or deletes mail with `mail:organize`; keys may all.
	const gate = emailSetGate(ctx.auth);

	for (const [creationId, value] of Object.entries((args.create ?? {}) as Record<string, Record<string, unknown>>)) {
		const result = gate.create
			? { error: gate.create }
			: await trackWrite(ctx, () => createDraft(ctx, value, writable)).catch((error) => ({
					error: createFailure(error),
				}));
		if ("error" in result) {
			refused.set(creationId, result.error);
			continue;
		}
		ctx.createdIds[creationId] = result.id;
		created.set(creationId, (await readStoredDraft(ctx, result.id, false)) ?? { id: result.id });
	}

	const updates = Object.entries((args.update ?? {}) as Record<string, Record<string, unknown>>);
	const rows = await loadMessages(
		ctx,
		updates.map(([id]) => id),
	);
	const byId = new Map(rows.map((row) => [row.id, row]));
	for (const [id, patch] of updates) {
		const row = byId.get(id);
		if (!row || !row.mailboxId) {
			notUpdated[id] = { type: "notFound" };
			continue;
		}
		if (gate.update || !canChange(row, row.mailboxId)) {
			notUpdated[id] = gate.update ?? { type: "forbidden" };
			continue;
		}
		const plan = planEmailUpdate(row, patch, accessible, !!ctx.kite);
		if ("error" in plan) {
			notUpdated[id] = plan.error;
			continue;
		}
		const refusal = await refuseFixedProperties(ctx, row, patch);
		if (refusal) {
			notUpdated[id] = refusal;
			continue;
		}
		const set = plan.set;
		if (Object.keys(set).length) await trackStatement(ctx, ctx.db.update(messages).set(set).where(eq(messages.id, id)));
		await recordEmailUpdate(ctx.env, ctx.auth.user, row, set);
		updated[id] = null;
	}

	const destroyIds = (args.destroy ?? []) as string[];
	const { destroyed, notDestroyed } = await destroyEmails(
		ctx,
		await loadMessages(ctx, destroyIds),
		destroyIds,
		// Held mail leaves the Screener by a decision about its sender.
		(row, mailboxId) => canChange(row, mailboxId) && gate.mayDestroy(row) && row.status !== SCREENING_STATUS,
		refused.size > 0,
	);

	const written = [...[...created.values()].map((item) => item.id), ...Object.keys(updated)];
	return {
		accountId: ctx.accountId,
		oldState,
		newState: await stateAfterWrites(
			ctx,
			oldState,
			[...written, ...destroyed].map((id) => `email:${id}`),
		),
		created: Object.fromEntries(created),
		updated,
		destroyed,
		notCreated: Object.fromEntries(refused),
		notUpdated,
		notDestroyed,
	};
};

/**
 * Import one uploaded `message/rfc822` blob as a draft (RFC 8621 §4.8). Clients
 * that compose MIME locally send by uploading it, importing it into Drafts and
 * then submitting it, so this is the first half of their send path. The raw
 * bytes are kept verbatim under `drafts/` and the parsed headers fill the
 * columns the rest of Kite reads, including `providerMessageId`, which is
 * what lets a client find its own draft again with a Message-ID header filter.
 */
async function importEmail(
	ctx: JmapContext,
	value: Record<string, unknown>,
	writable: Set<string>,
): Promise<{ id: string } | { error: JmapSetError }> {
	const target = resolveDraftsMailbox(value.mailboxIds, writable);
	if ("error" in target) return target;

	const blob = typeof value.blobId === "string" ? decodeBlobId(value.blobId) : null;
	if (!blob || blob.kind !== "up")
		return { error: { type: "blobNotFound", description: "blobId must name an upload from this account" } };
	const upload = await readUpload(ctx, blob.id);
	if (!upload) return { error: { type: "blobNotFound", description: "No such upload" } };
	if (upload.content.byteLength === 0) return { error: { type: "invalidEmail", description: "The blob is empty" } };
	if (upload.content.byteLength > LIMITS.maxSizeUpload)
		return { error: { type: "tooLarge", description: "The message exceeds maxSizeUpload" } };

	let parsed: Awaited<ReturnType<typeof parseRawMime>>;
	try {
		parsed = await parseRawMime(upload.content);
	} catch (error) {
		return {
			error: {
				type: "invalidEmail",
				description: error instanceof Error ? error.message : "The blob is not a MIME message",
			},
		};
	}
	const draftFrom = parsedDraftFrom(parsed);
	if ("error" in draftFrom) return draftFrom;

	try {
		validateAttachments(parsed.attachments);
	} catch (error) {
		return { error: { type: "tooLarge", description: (error as Error).message } };
	}
	const allowed = await draftSender(ctx, draftFrom.fromAddr, target.mailboxId);
	if ("error" in allowed) return allowed;
	const { sender } = allowed;

	const flags = importFlags(value.keywords);
	const id = newId("msg");
	const rawKey = rawDraftKey(id);
	const insert = draftInsert(ctx, id, {
		mailboxId: sender.mailboxId,
		fromAddr: sender.fromAddr,
		toAddr: parsed.toAddr ?? "",
		ccAddr: parsed.ccAddr,
		bccAddr: parsed.bccAddr,
		subject: parsed.subject,
		textBody: parsed.text,
		htmlBody: parsed.html,
		inReplyTo: parsed.inReplyTo,
		references: parsed.references.length ? parsed.references.join(" ") : null,
		read: flags.read,
		starred: flags.starred,
		// Angle brackets are kept, as inbound rows store them.
		providerMessageId: parsed.messageId,
		threadId: await resolveThreadId(ctx.db, {
			mailboxId: sender.mailboxId,
			messageId: parsed.messageId,
			inReplyTo: parsed.inReplyTo,
			references: parsed.references,
		}),
		createdAt: parseReceivedAt(value.receivedAt) ?? parsed.date ?? new Date(),
		rawR2Key: rawKey,
	});

	// The bytes first, then the row with all its files, so a message is never half imported.
	await storeRawDraftMime(ctx, id, upload.content);
	await attachFiles(
		ctx.env,
		{ messageId: id, userId: ctx.auth.userId, message: { insert, rawKey } },
		parsed.attachments.map(({ content, type, filename, disposition, contentId }) => ({
			as: { filename, contentType: type, disposition: disposition ?? "attachment", contentId: contentId ?? null },
			read: async () => content,
		})),
	);
	// The bytes belong to the message now, so release the upload.
	try {
		await deleteUpload(ctx, blob.id);
	} catch (error) {
		// The import is already complete. Failing it here would make a client retry
		// and create a duplicate draft merely because temporary cleanup failed.
		console.warn(`Failed to delete claimed JMAP upload ${blob.id}`, error);
	}
	return { id };
}

export const emailImport: JmapMethodHandler = async (ctx, args) => {
	const oldState = await currentEmailState(ctx);
	if (args.ifInState && args.ifInState !== oldState) return { type: "stateMismatch" };
	const emails = (args.emails ?? {}) as Record<string, Record<string, unknown>>;
	if (Object.keys(emails).length > LIMITS.maxObjectsInSet) throw new JmapError("requestTooLarge");
	const { writable } = emailWriteAccess(await listJmapMailboxes(ctx), ctx.auth.userId);
	const created: Record<string, unknown> = {};
	const notCreated: Record<string, unknown> = {};

	for (const [creationId, value] of Object.entries(emails)) {
		const result = await trackWrite(ctx, () => importEmail(ctx, value ?? {}, writable)).catch((error) => ({
			error: createFailure(error, "Email/import"),
		}));
		if ("error" in result) {
			notCreated[creationId] = result.error;
			continue;
		}
		ctx.createdIds[creationId] = result.id;
		// The same values Email/get would answer, so the client can act on them straight away.
		const object = await readStoredDraft(ctx, result.id, true);
		created[creationId] = object
			? { id: object.id, blobId: object.blobId, threadId: object.threadId, size: object.size }
			: { id: result.id };
	}

	const written = Object.values(created).map((item) => `email:${(item as { id: string }).id}`);
	return {
		accountId: ctx.accountId,
		oldState,
		newState: await stateAfterWrites(ctx, oldState, written),
		created,
		notCreated,
	};
};

export const emailUnsupported =
	(method: string): JmapMethodHandler =>
	async () => ({ type: "unknownMethod", description: `${method} is not supported` });

/** Thread/get: every message sharing a thread key, oldest first. */
export const threadGet: JmapMethodHandler = async (ctx, args) => {
	const ids = args.ids as string[] | null | undefined;
	if (!ids) throw new JmapError("requestTooLarge", "Thread/get needs an explicit list of ids");
	if (ids.length > LIMITS.maxObjectsInGet) throw new JmapError("requestTooLarge");
	const { condition } = await scope(ctx, { held: !!ctx.kite });
	const state = await getEmailState(ctx);
	const threadKey = sql<string>`coalesce(${messages.threadId}, ${messages.id})`;
	const rows = await queryInChunks(ids, (chunk) =>
		ctx.db
			.select({ id: messages.id, thread: threadKey })
			.from(messages)
			.where(and(condition, inArray(threadKey, chunk)))
			.orderBy(asc(messages.createdAt)),
	);
	const grouped = new Map<string, string[]>();
	for (const row of rows) {
		const list = grouped.get(row.thread);
		if (list) list.push(row.id);
		else grouped.set(row.thread, [row.id]);
	}
	return {
		accountId: ctx.accountId,
		state,
		list: Array.from(grouped, ([id, emailIds]) => ({ id, emailIds })),
		notFound: notFoundIds(ids, grouped),
	};
};

export const threadChanges: JmapMethodHandler = mailThreadChanges;

/** SearchSnippet/get: the subject and a body excerpt around the first match, with <mark> tags. */
export const searchSnippetGet: JmapMethodHandler = async (ctx, args) => {
	const ids = (args.emailIds as string[]) ?? [];
	const filter = (args.filter ?? {}) as { text?: string; subject?: string; body?: string };
	const term = (filter.text ?? filter.body ?? filter.subject ?? "").trim();
	const rows = await loadMessages(ctx, ids);
	const found = new Set<string>();
	const escape = (value: string) =>
		value.replace(/[&<>]/g, (char) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" })[char]!);
	const highlight = (value: string | null) => {
		if (!value) return null;
		if (!term) return escape(value);
		const re = new RegExp(term.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "ig");
		return escape(value).replace(re, (match) => `<mark>${match}</mark>`);
	};
	const list = rows.map((row) => {
		found.add(row.id);
		const body = row.textBody ?? row.snippet ?? "";
		let excerpt: string | null = null;
		if (term) {
			const index = body.toLowerCase().indexOf(term.toLowerCase());
			if (index >= 0) excerpt = highlight(body.slice(Math.max(index - 80, 0), index + 160));
		}
		return { emailId: row.id, subject: highlight(row.subject), preview: excerpt };
	});
	return { accountId: ctx.accountId, list, notFound: notFoundIds(ids, found) };
};

export { count, desc, mailboxRefCondition, invalidArguments };
