import { and, asc, count, desc, eq, inArray, ne, sql } from "drizzle-orm";
import { inJsonArray, queryInChunks } from "@/db/chunk-utils";
import { messages } from "@/db/schema";
import { newId } from "@/lib/ids";
import { buildSnippet, parseRawMime } from "@/lib/email/parse";
import { getAuthorizedSenderAddress } from "@/lib/email/sender";
import { formatEmailAddress, joinEmailAddressList } from "@/lib/email/address";
import { replyThreadId, resolveThreadId } from "@/lib/email/threading";
import { storeMessageAttachments } from "@/lib/email/attachments";
import { deleteMessageWithObjects } from "@/lib/email/message-cleanup";
import { canOffloadHtmlBodies, loadMessageBodies } from "@/lib/email/bodies";
import { SCREENING_STATUS } from "@/lib/screener/screener-utils";
import { visibleDraftsCondition } from "@/lib/messages/mailbox-scope";
import { messageColumnsWithoutBodies, withStoredBodies } from "@/lib/messages/body-batches";
import { emailSetGate, jmapSender } from "./app-scope-utils";
import { LIMITS, KEYWORD_FLAGGED, KEYWORD_SEEN } from "./constants";
import { JmapError, invalidArguments } from "./errors";
import { decodeBlobId, decodeMailboxRef, roleToStatus } from "./ids";
import { buildEmailObject, loadAttachmentsByMessage, resolveHeaderProperty } from "./email-objects";
import { importFlags, parsedDraftFrom, parseReceivedAt, resolveDraftsMailbox } from "./email-import-utils";
import { draftHeaders } from "./compose-utils";
import { filterToSql, mailboxRefCondition, sortToSql } from "./email-query";
import { integerArgument, queryEmailPage } from "./email-query-page";
import { inJmapEmailScope, type JmapEmailScope } from "./email-scope-utils";
import { currentEmailState, getEmailState, stateAfterWrites } from "./state";
import { mailEmailChanges, mailThreadChanges } from "./changes";
import { unescapePointerToken } from "./pointer-utils";
import { listAccessibleMailboxIdSet, listJmapMailboxes } from "./access";
import { emailWriteAccess, refuseDraftMove } from "./email-access";
import { destroyEmails, recordEmailUpdate } from "./email-destroy";
import { deleteUpload, readUpload, storeRawDraftMime } from "./blobs";
import type {
	Comparator,
	DraftRow,
	EmailAddressObject,
	Filter,
	JmapContext,
	JmapMethodHandler,
	JmapSetError,
	MailboxRef,
} from "./types";
import type { AttachmentContent } from "@/lib/email/attachment-types";

type MessageRow = typeof messages.$inferSelect;

/** Email properties built from the bodies; anything else reads only the row, so offloaded HTML is not fetched. */
const BODY_PROPERTIES = new Set(["size", "bodyStructure", "bodyValues", "textBody", "htmlBody"]);

/** Insert a draft and return its id. Drafts are outbound mail that has not been sent. */
async function insertDraft(ctx: JmapContext, row: DraftRow): Promise<string> {
	const id = newId("msg");
	await ctx.db.insert(messages).values({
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
	return id;
}

async function scope(ctx: JmapContext) {
	const ids = Array.from(await listAccessibleMailboxIdSet(ctx));
	return {
		ids,
		// One JSON parameter however many mailboxes the user reads, so the id batches keep the rest of D1's cap.
		// Mail held in the Screener is invisible to JMAP until its sender is approved, and another
		// user's draft always: drafts are private to their author, so each sees only their own in Drafts.
		condition: and(
			ne(messages.status, SCREENING_STATUS),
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
	const found = new Set<string>();
	const list = rows.map((row) => {
		found.add(row.id);
		const full = buildEmailObject(row, attachments.get(row.id) ?? [], { fetchBodies, maxBodyValueBytes });
		if (!properties) return full;
		const picked: Record<string, unknown> = { id: row.id };
		for (const key of properties) {
			if (key.startsWith("header:")) picked[key] = resolveHeaderProperty(row, key);
			else if (key in full) picked[key] = (full as Record<string, unknown>)[key];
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
	const { ids: accessibleIds, condition } = await scope(ctx);
	const sizing = { bodySizeColumn: await canOffloadHtmlBodies(ctx.env) };
	const filter = filterToSql(args.filter as Filter | null | undefined, new Set(accessibleIds), sizing);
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

/** Where a patched `mailboxIds` puts the message: exactly one JMAP mailbox is supported. */
type MoveTarget = { status?: string; folderId?: string | null } | { error: Record<string, unknown> } | null;

/** The move a patch asks for; never into or out of Drafts (`refuseDraftMove`). */
function targetFromMailboxIds(row: MessageRow, patch: Record<string, unknown>, accessible: Set<string>): MoveTarget {
	return refuseDraftMove(row.status, requestedMove(row, patch, accessible));
}

function requestedMove(row: MessageRow, patch: Record<string, unknown>, accessible: Set<string>): MoveTarget {
	let ids: string[] | null = null;
	if (patch.mailboxIds && typeof patch.mailboxIds === "object") {
		ids = Object.entries(patch.mailboxIds as Record<string, boolean>)
			.filter(([, on]) => on)
			.map(([id]) => id);
	} else {
		const current = new Set(
			Object.keys(buildEmailObject(row, [], { fetchBodies: false, maxBodyValueBytes: 0 }).mailboxIds),
		);
		let touched = false;
		for (const [key, value] of Object.entries(patch)) {
			if (!key.startsWith("mailboxIds/")) continue;
			touched = true;
			// RFC 8620 §5.3: patch keys are JSON Pointers, so the `~` in a role ref arrives as `~0`.
			const id = unescapePointerToken(key.slice("mailboxIds/".length));
			if (value) current.add(id);
			else current.delete(id);
		}
		if (touched) ids = Array.from(current);
	}
	if (!ids) return null;
	if (ids.length !== 1)
		return {
			error: {
				type: "invalidProperties",
				properties: ["mailboxIds"],
				description: "A message belongs to exactly one mailbox",
			},
		};
	const ref: MailboxRef | null = decodeMailboxRef(ids[0]);
	if (!ref || !accessible.has(ref.mailboxId))
		return { error: { type: "invalidProperties", properties: ["mailboxIds"], description: "Unknown mailbox" } };
	if (ref.mailboxId !== row.mailboxId)
		return {
			error: {
				type: "invalidProperties",
				properties: ["mailboxIds"],
				description: "Messages cannot move between accounts' mailboxes",
			},
		};
	if (ref.kind === "account")
		return {
			error: {
				type: "invalidProperties",
				properties: ["mailboxIds"],
				description: "Choose a folder or system mailbox",
			},
		};
	if (ref.kind === "folder")
		return {
			status: row.direction === "outbound" && row.status !== "draft" ? "sent" : "received",
			folderId: ref.folderId,
		};
	if (ref.role === "sent" && row.direction === "inbound")
		return {
			error: {
				type: "invalidProperties",
				properties: ["mailboxIds"],
				description: "Received mail cannot be moved to Sent",
			},
		};
	return { status: roleToStatus(ref.role), folderId: null };
}

function keywordsFromPatch(patch: Record<string, unknown>): { read?: boolean; starred?: boolean } {
	const result: { read?: boolean; starred?: boolean } = {};
	const apply = (keyword: string, value: unknown) => {
		if (keyword === KEYWORD_SEEN) result.read = !!value;
		if (keyword === KEYWORD_FLAGGED) result.starred = !!value;
	};
	if (patch.keywords && typeof patch.keywords === "object") {
		const map = patch.keywords as Record<string, boolean>;
		result.read = !!map[KEYWORD_SEEN];
		result.starred = !!map[KEYWORD_FLAGGED];
	}
	for (const [key, value] of Object.entries(patch)) {
		if (key.startsWith("keywords/")) apply(unescapePointerToken(key.slice("keywords/".length)), value);
	}
	return result;
}

/** Drafts are the only thing a client creates; everything else is a flag or a move. */
async function createDraft(ctx: JmapContext, value: Record<string, unknown>, accessible: Set<string>) {
	const target = resolveDraftsMailbox(value.mailboxIds, accessible);
	if ("error" in target) return target;
	const from = (value.from as EmailAddressObject[] | undefined)?.[0]?.email;
	if (!from) return { error: { type: "invalidProperties", properties: ["from"] } };
	const headers = draftHeaders(value);
	if ("error" in headers) return headers;
	let sender: { fromAddr: string; mailboxId: string };
	try {
		sender = await getAuthorizedSenderAddress(ctx.env, jmapSender(ctx.auth, from, target.mailboxId));
	} catch (error) {
		return {
			error: {
				type: "forbidden",
				description: error instanceof Error ? error.message : "Cannot send from that address",
			},
		};
	}
	const addressList = (list: unknown) =>
		Array.isArray(list)
			? joinEmailAddressList((list as EmailAddressObject[]).map((item) => formatEmailAddress(item.email, item.name)))
			: "";
	const bodyValues = (value.bodyValues ?? {}) as Record<string, { value: string }>;
	const partText = (parts: unknown) =>
		Array.isArray(parts) && parts[0]?.partId ? (bodyValues[parts[0].partId]?.value ?? "") : "";
	const text = partText(value.textBody);
	const html = partText(value.htmlBody);
	const id = await insertDraft(ctx, {
		mailboxId: sender.mailboxId,
		fromAddr: sender.fromAddr,
		toAddr: addressList(value.to),
		ccAddr: addressList(value.cc) || null,
		bccAddr: addressList(value.bcc) || null,
		subject: typeof value.subject === "string" ? value.subject : null,
		textBody: text || null,
		htmlBody: html || null,
		inReplyTo: headers.inReplyTo,
		references: headers.references.join(" ") || null,
		providerMessageId: headers.messageId,
		threadId: await replyThreadId(ctx.db, { mailboxId: sender.mailboxId, ...headers }),
	});

	const uploads: AttachmentContent[] = [];
	for (const part of (value.attachments as
		Array<{ blobId?: string; name?: string; type?: string; disposition?: string; cid?: string }> | undefined) ?? []) {
		const blob = part.blobId ? decodeBlobId(part.blobId) : null;
		if (!blob || blob.kind !== "up") continue;
		const upload = await readUpload(ctx, blob.id);
		if (!upload) continue;
		uploads.push({
			filename: part.name ?? upload.name ?? "attachment",
			type: part.type ?? upload.type,
			content: upload.content,
			disposition: part.disposition === "inline" ? ("inline" as const) : ("attachment" as const),
			contentId: part.cid ?? null,
		});
	}
	if (uploads.length) {
		try {
			await storeMessageAttachments(ctx.env, id, uploads);
		} catch (error) {
			await ctx.db.delete(messages).where(eq(messages.id, id));
			return {
				error: { type: "tooLarge", description: error instanceof Error ? error.message : "Attachments rejected" },
			};
		}
	}
	return { id };
}

export const emailSet: JmapMethodHandler = async (ctx, args) => {
	const oldState = await currentEmailState(ctx);
	if (args.ifInState && args.ifInState !== oldState) return { type: "stateMismatch" };
	const accessible = await listAccessibleMailboxIdSet(ctx);
	const { writable, canChange } = emailWriteAccess(await listJmapMailboxes(ctx), ctx.auth.userId);
	const created: Record<string, unknown> = {};
	const notCreated: Record<string, unknown> = {};
	const updated: Record<string, null> = {};
	const notUpdated: Record<string, unknown> = {};
	// An app token writes drafts with `mail:send` and moves, flags or deletes mail with `mail:organize`; keys may all.
	const gate = emailSetGate(ctx.auth);

	for (const [creationId, value] of Object.entries((args.create ?? {}) as Record<string, Record<string, unknown>>)) {
		const result = gate.create ? { error: gate.create } : await createDraft(ctx, value, writable);
		if ("error" in result) {
			notCreated[creationId] = result.error;
			continue;
		}
		ctx.createdIds[creationId] = result.id;
		const [row] = await loadMessages(ctx, [result.id]);
		created[creationId] = row
			? buildEmailObject(row, [], { fetchBodies: false, maxBodyValueBytes: 0 })
			: { id: result.id };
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
		const move = targetFromMailboxIds(row, patch, accessible);
		if (move && "error" in move) {
			notUpdated[id] = move.error;
			continue;
		}
		const flags = keywordsFromPatch(patch);
		const set: Partial<MessageRow> = {};
		if (flags.read !== undefined) set.read = flags.read;
		if (flags.starred !== undefined) set.starred = flags.starred;
		if (move) {
			if (move.status !== undefined) set.status = move.status;
			if (move.folderId !== undefined) set.folderId = move.folderId;
		}
		if (Object.keys(set).length) await ctx.db.update(messages).set(set).where(eq(messages.id, id));
		await recordEmailUpdate(ctx.env, ctx.auth.user, row, set);
		updated[id] = null;
	}

	// JMAP destroy is permanent; Kite keeps a trash, so destroy moves there
	// and a second destroy from Trash deletes the row.
	const destroyIds = (args.destroy ?? []) as string[];
	const { destroyed, notDestroyed } = await destroyEmails(
		ctx,
		await loadMessages(ctx, destroyIds),
		destroyIds,
		(row, mailboxId) => canChange(row, mailboxId) && gate.mayDestroy(row),
	);

	const written = [...Object.values(created).map((item) => (item as { id: string }).id), ...Object.keys(updated)];
	return {
		accountId: ctx.accountId,
		oldState,
		newState: await stateAfterWrites(
			ctx,
			oldState,
			[...written, ...destroyed].map((id) => `email:${id}`),
		),
		created,
		updated,
		destroyed,
		notCreated,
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

	let sender: { fromAddr: string; mailboxId: string };
	try {
		sender = await getAuthorizedSenderAddress(ctx.env, jmapSender(ctx.auth, draftFrom.fromAddr, target.mailboxId));
	} catch (error) {
		return {
			error: {
				type: "forbidden",
				description: error instanceof Error ? error.message : "Cannot send from that address",
			},
		};
	}

	const flags = importFlags(value.keywords);
	const id = await insertDraft(ctx, {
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
	});

	// Nothing may be left half-imported, so the row and the bytes go together.
	let rawR2Key: string | null = null;
	try {
		rawR2Key = await storeRawDraftMime(ctx, id, upload.content);
		await ctx.db.update(messages).set({ rawR2Key }).where(eq(messages.id, id));
		if (parsed.attachments.length) await storeMessageAttachments(ctx.env, id, parsed.attachments);
	} catch (error) {
		try {
			await deleteMessageWithObjects(ctx.env, ctx.db, id, rawR2Key);
		} catch (cleanupError) {
			console.error(`Failed to clean up rejected Email/import draft ${id}`, cleanupError);
		}
		return {
			error: { type: "tooLarge", description: error instanceof Error ? error.message : "Attachments rejected" },
		};
	}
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
		const result = await importEmail(ctx, value ?? {}, writable);
		if ("error" in result) {
			notCreated[creationId] = result.error;
			continue;
		}
		ctx.createdIds[creationId] = result.id;
		const [row] = await loadMessages(ctx, [result.id]);
		if (!row) {
			notCreated[creationId] = { type: "serverFail", description: "The imported message could not be read back" };
			continue;
		}
		// The same values Email/get would answer, so the client can act on them straight away.
		const object = buildEmailObject(row, (await loadAttachmentsByMessage(ctx, [row.id])).get(row.id) ?? [], {
			fetchBodies: false,
			maxBodyValueBytes: 0,
		});
		created[creationId] = { id: object.id, blobId: object.blobId, threadId: object.threadId, size: object.size };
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
	const { condition } = await scope(ctx);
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
