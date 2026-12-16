import { and, count, eq, inArray, isNull, sql } from "drizzle-orm";
import { queryInChunks } from "@/db/chunk-utils";
import { folders, messages } from "@/db/schema";
import { insertRow } from "@/lib/db/pending-columns";
import { newId } from "@/lib/ids";
import { SCREENING_STATUS } from "@/lib/screener/screener-utils";
import { visibleDraftsCondition } from "@/lib/messages/mailbox-scope";
import { loadMessageCountRows, type CountRow } from "@/lib/messages/count-rows";
import { JmapError } from "./errors";
import { decodeMailboxRef, encodeMailboxRef, roleToStatus, SYSTEM_ROLES } from "./ids";
import { currentEmailState, getMailboxState, stateAfterWrites } from "./state";
import { mailMailboxChanges, trackStatement, trackWrite } from "./changes";
import { mailboxColors, webMailboxCounts } from "./kite";
import { KITE_MAILBOX_PROPERTIES, requestedKiteProperties } from "./kite-utils";
import type { AccessibleMailbox, JmapContext, JmapMethodHandler, SystemRole } from "./types";
import { listFoldersByMailbox, listJmapMailboxes } from "./access";

const ROLE_NAMES: Record<SystemRole, string> = {
	inbox: "Inbox",
	sent: "Sent",
	drafts: "Drafts",
	archive: "Archive",
	junk: "Spam",
	trash: "Trash",
};
const ROLE_ORDER: Record<SystemRole, number> = { inbox: 1, drafts: 2, sent: 3, archive: 4, junk: 5, trash: 6 };

type Counts = { total: number; unread: number };

type CountedRow = { mailboxId: string | null; status: string; folderId: string | null; total: number; unread: number };

/**
 * Per-mailbox tallies in one pass: rows grouped by (mailbox, status, folder) are folded into the JMAP Mailbox each
 * combination belongs to. With `rows`, the web's grouped rows (`loadMessageCountRows`, read for `kite:unreadEmails`)
 * are folded instead of reading the messages a second time; other users' templates, which the web counts, are not.
 */
async function loadCounts(ctx: JmapContext, mailboxIds: string[], rows?: CountRow[]): Promise<Map<string, Counts>> {
	if (rows)
		return foldCounts(
			rows
				.filter((row) => !row.othersTemplate)
				.map((row) => {
					const total = row.total ?? 1;
					return { ...row, total, unread: row.direction === "inbound" && !row.read ? total : 0 };
				}),
		);
	if (mailboxIds.length === 0) return new Map();
	// Grouped by mailbox, so a mailbox's rows never span two chunks.
	return foldCounts(
		await queryInChunks(mailboxIds, (chunk) =>
			ctx.db
				.select({
					mailboxId: messages.mailboxId,
					status: messages.status,
					folderId: messages.folderId,
					total: count(),
					unread: sql<number>`sum(case when ${messages.read} = 0 and ${messages.direction} = 'inbound' then 1 else 0 end)`,
				})
				.from(messages)
				.where(and(inArray(messages.mailboxId, chunk), visibleDraftsCondition(ctx.auth.userId)))
				.groupBy(messages.mailboxId, messages.status, messages.folderId),
		),
	);
}

function foldCounts(rows: CountedRow[]): Map<string, Counts> {
	const result = new Map<string, Counts>();
	const add = (key: string, row: CountedRow) => {
		const current = result.get(key) ?? { total: 0, unread: 0 };
		result.set(key, { total: current.total + row.total, unread: current.unread + Number(row.unread ?? 0) });
	};
	for (const row of rows) {
		if (!row.mailboxId || row.status === SCREENING_STATUS) continue;
		add(encodeMailboxRef({ kind: "account", mailboxId: row.mailboxId }), row);
		if (row.folderId) {
			add(encodeMailboxRef({ kind: "folder", mailboxId: row.mailboxId, folderId: row.folderId }), row);
			continue;
		}
		const role = statusRole(row.status);
		if (role) add(encodeMailboxRef({ kind: "role", mailboxId: row.mailboxId, role }), row);
	}
	return result;
}

function statusRole(status: string): SystemRole | null {
	for (const role of SYSTEM_ROLES) if (roleToStatus(role) === status) return role;
	if (status === "queued" || status === "failed") return "sent";
	return null;
}

function rights(mailbox: AccessibleMailbox, system: boolean) {
	const canWrite = mailbox.permission !== "read_only";
	const canSend =
		mailbox.permission === "send_as" || mailbox.permission === "send_on_behalf" || mailbox.permission === "full_access";
	return {
		mayReadItems: true,
		mayAddItems: canWrite,
		mayRemoveItems: canWrite,
		maySetSeen: canWrite,
		maySetKeywords: canWrite,
		mayCreateChild: mailbox.permission === "full_access",
		mayRename: !system && mailbox.permission === "full_access",
		mayDelete: !system && mailbox.permission === "full_access",
		maySubmit: canSend,
	};
}

/**
 * Every Mailbox object visible to the account; with `colors` (urn:kite:app's `kite:color`, asked for by name) each
 * carries its colour: the Kite mailbox its mark's, a folder the one picked for it, a system mailbox none. With
 * `webCounts` (`kite:unreadEmails`, `kite:totalEmails`) each carries the numbers the web shows for it.
 */
export async function buildAllMailboxes(ctx: JmapContext, options: { colors?: boolean; webCounts?: boolean } = {}) {
	const accessible = await listJmapMailboxes(ctx);
	const ids = accessible.map((row) => row.id);
	// The web's numbers come from the web's own grouped rows, and JMAP's are added up from the same rows: one read.
	const countRows = options.webCounts ? loadMessageCountRows(ctx.db, ids, ctx.auth.userId) : undefined;
	const [foldersByMailbox, counts, colors, web] = await Promise.all([
		listFoldersByMailbox(ctx, ids),
		countRows ? countRows.then((rows) => loadCounts(ctx, ids, rows)) : loadCounts(ctx, ids),
		options.colors ? mailboxColors(ctx, accessible) : null,
		countRows ? countRows.then((rows) => webMailboxCounts(rows, accessible)) : null,
	]);
	const color = (value: string | null | undefined) => (colors ? { "kite:color": value ?? null } : {});
	const webCount = (count: { total: number; unread: number } | undefined) =>
		web ? { "kite:totalEmails": count?.total ?? 0, "kite:unreadEmails": count?.unread ?? 0 } : {};
	const list: Array<Record<string, unknown>> = [];
	let sortBase = 0;

	for (const mailbox of accessible) {
		const address = `${mailbox.localPart}@${mailbox.hostname}`;
		const accountId = encodeMailboxRef({ kind: "account", mailboxId: mailbox.id });
		const accountCounts = counts.get(accountId) ?? { total: 0, unread: 0 };
		list.push({
			id: accountId,
			name: mailbox.displayName ? `${mailbox.displayName} <${address}>` : address,
			parentId: null,
			role: null,
			sortOrder: sortBase,
			totalEmails: accountCounts.total,
			unreadEmails: accountCounts.unread,
			totalThreads: accountCounts.total,
			unreadThreads: accountCounts.unread,
			myRights: rights(mailbox, true),
			isSubscribed: true,
			...color(colors?.get(mailbox.id)),
			...webCount(web?.fixed.get(accountId)),
		});
		for (const role of SYSTEM_ROLES) {
			const id = encodeMailboxRef({ kind: "role", mailboxId: mailbox.id, role });
			const c = counts.get(id) ?? { total: 0, unread: 0 };
			list.push({
				id,
				name: ROLE_NAMES[role],
				parentId: accountId,
				role,
				sortOrder: sortBase + ROLE_ORDER[role],
				totalEmails: c.total,
				unreadEmails: role === "inbox" ? c.unread : 0,
				totalThreads: c.total,
				unreadThreads: role === "inbox" ? c.unread : 0,
				myRights: rights(mailbox, true),
				isSubscribed: true,
				...color(null),
				...webCount(web?.fixed.get(id)),
			});
		}
		for (const folder of foldersByMailbox.get(mailbox.id) ?? []) {
			const id = encodeMailboxRef({ kind: "folder", mailboxId: mailbox.id, folderId: folder.id });
			const c = counts.get(id) ?? { total: 0, unread: 0 };
			list.push({
				id,
				name: folder.name,
				parentId: accountId,
				role: null,
				sortOrder: sortBase + 10,
				totalEmails: c.total,
				unreadEmails: c.unread,
				totalThreads: c.total,
				unreadThreads: c.unread,
				myRights: rights(mailbox, false),
				isSubscribed: true,
				...color(folder.color),
				...webCount(web?.folders[folder.id]),
			});
		}
		sortBase += 100;
	}
	return list;
}

export const mailboxGet: JmapMethodHandler = async (ctx, args) => {
	// The state before the data: a change while reading is then reported again rather than skipped.
	const state = await getMailboxState(ctx);
	const properties = args.properties as string[] | null | undefined;
	const kite = requestedKiteProperties(KITE_MAILBOX_PROPERTIES, properties, !!ctx.kite);
	const all = await buildAllMailboxes(ctx, {
		colors: kite.has("kite:color"),
		webCounts: kite.has("kite:unreadEmails") || kite.has("kite:totalEmails"),
	});
	const ids = args.ids as string[] | null | undefined;
	const wanted = ids ? all.filter((item) => ids.includes(item.id as string)) : all;
	const found = new Set(wanted.map((item) => item.id as string));
	return {
		accountId: ctx.accountId,
		state,
		list: wanted.map((item) => pick(item, properties)),
		notFound: ids ? ids.filter((id) => !found.has(id)) : [],
	};
};

export const mailboxQuery: JmapMethodHandler = async (ctx, args) => {
	const queryState = await getMailboxState(ctx);
	const all = await buildAllMailboxes(ctx);
	const filter = (args.filter ?? {}) as {
		parentId?: string | null;
		name?: string;
		role?: string | null;
		hasAnyRole?: boolean;
	};
	let rows = all;
	if (filter.parentId !== undefined) rows = rows.filter((item) => item.parentId === filter.parentId);
	if (filter.name) rows = rows.filter((item) => String(item.name).toLowerCase().includes(filter.name!.toLowerCase()));
	if (filter.role !== undefined) rows = rows.filter((item) => item.role === filter.role);
	if (filter.hasAnyRole !== undefined) rows = rows.filter((item) => (item.role !== null) === filter.hasAnyRole);
	rows = [...rows].sort((a, b) => Number(a.sortOrder) - Number(b.sortOrder));
	const position = Math.max(Number(args.position ?? 0), 0);
	const limit = args.limit == null ? rows.length : Math.max(Number(args.limit), 0);
	return {
		accountId: ctx.accountId,
		queryState,
		canCalculateChanges: false,
		position,
		ids: rows.slice(position, position + limit).map((item) => item.id),
		total: rows.length,
	};
};

export const mailboxChanges: JmapMethodHandler = mailMailboxChanges;

/** Folders can be created, renamed and removed; system mailboxes cannot. */
export const mailboxSet: JmapMethodHandler = async (ctx, args) => {
	const oldState = await currentEmailState(ctx);
	if (args.ifInState && args.ifInState !== oldState) return { type: "stateMismatch" };
	const accessible = await listJmapMailboxes(ctx);
	const created: Record<string, unknown> = {};
	const notCreated: Record<string, unknown> = {};
	const updated: Record<string, null> = {};
	const notUpdated: Record<string, unknown> = {};
	const destroyed: string[] = [];
	const notDestroyed: Record<string, unknown> = {};
	/** The log rows this call writes (`stateAfterWrites`): its folders and the mail a destroy moved. */
	const written: string[] = [];

	for (const [creationId, value] of Object.entries((args.create ?? {}) as Record<string, Record<string, unknown>>)) {
		const parent = typeof value.parentId === "string" ? decodeMailboxRef(value.parentId) : null;
		const name = typeof value.name === "string" ? value.name.trim() : "";
		const mailbox = parent && accessible.find((row) => row.id === parent.mailboxId);
		if (!parent || parent.kind !== "account" || !mailbox || mailbox.permission !== "full_access") {
			notCreated[creationId] = {
				type: "invalidProperties",
				properties: ["parentId"],
				description: "Folders live directly under a mailbox",
			};
			continue;
		}
		if (!name || name.length > 80) {
			notCreated[creationId] = { type: "invalidProperties", properties: ["name"] };
			continue;
		}
		const id = newId("fld");
		try {
			await trackWrite(ctx, () =>
				insertRow(ctx.db, folders, { id, userId: mailbox.userId, mailboxId: mailbox.id, name }),
			);
		} catch {
			notCreated[creationId] = {
				type: "invalidProperties",
				properties: ["name"],
				description: "A folder with that name already exists",
			};
			continue;
		}
		const jmapId = encodeMailboxRef({ kind: "folder", mailboxId: mailbox.id, folderId: id });
		written.push(`folder:${id}`);
		ctx.createdIds[creationId] = jmapId;
		created[creationId] = {
			id: jmapId,
			role: null,
			sortOrder: 0,
			totalEmails: 0,
			unreadEmails: 0,
			totalThreads: 0,
			unreadThreads: 0,
			isSubscribed: true,
		};
	}

	for (const [id, patch] of Object.entries((args.update ?? {}) as Record<string, Record<string, unknown>>)) {
		const failure = await updateFolder(ctx, accessible, id, patch);
		if (failure) notUpdated[id] = failure;
		else {
			updated[id] = null;
			written.push(...folderRows(id));
		}
	}

	for (const id of (args.destroy ?? []) as string[]) {
		const failure = await destroyFolder(ctx, accessible, id, !!args.onDestroyRemoveEmails, written);
		if (failure) notDestroyed[id] = failure;
		else {
			destroyed.push(id);
			written.push(...folderRows(id));
		}
	}

	return {
		accountId: ctx.accountId,
		oldState,
		newState: await stateAfterWrites(ctx, oldState, written),
		created,
		updated,
		destroyed,
		notCreated,
		notUpdated,
		notDestroyed,
	};
};

export function pick(item: Record<string, unknown>, properties: string[] | null | undefined): Record<string, unknown> {
	if (!properties) return item;
	const result: Record<string, unknown> = { id: item.id };
	for (const key of properties) if (key in item) result[key] = item[key];
	return result;
}

export function ensureJmapError(error: unknown): never {
	if (error instanceof JmapError) throw error;
	throw error;
}

type SetError = { type: string; description?: string; properties?: string[] };

/**
 * Resolves a folder Mailbox id to a folder that really belongs to that mailbox, so a folder
 * id from one mailbox paired with another mailbox's id never reaches a query.
 */
/** The log row of a JMAP folder id, if it names one. */
function folderRows(id: string): string[] {
	const ref = decodeMailboxRef(id);
	return ref?.kind === "folder" ? [`folder:${ref.folderId}`] : [];
}

async function resolveFolder(ctx: JmapContext, accessible: AccessibleMailbox[], id: string) {
	const ref = decodeMailboxRef(id);
	const mailbox = ref && accessible.find((row) => row.id === ref.mailboxId);
	if (!ref || !mailbox) return null;
	if (ref.kind !== "folder") return { mailbox, folderId: null };
	const [folder] = await ctx.db
		.select({ id: folders.id })
		.from(folders)
		.where(and(eq(folders.id, ref.folderId), eq(folders.mailboxId, mailbox.id)))
		.limit(1);
	return folder ? { mailbox, folderId: folder.id } : null;
}

async function updateFolder(
	ctx: JmapContext,
	accessible: AccessibleMailbox[],
	id: string,
	patch: Record<string, unknown>,
): Promise<SetError | null> {
	const target = await resolveFolder(ctx, accessible, id);
	if (!target) return { type: "notFound" };
	const keys = Object.keys(patch).filter((key) => key !== "isSubscribed" && key !== "sortOrder");
	if (!keys.length) return null;
	if (!target.folderId) return { type: "forbidden", description: "System mailboxes cannot be changed" };
	if (target.mailbox.permission !== "full_access") return { type: "forbidden" };
	if (keys.some((key) => key !== "name"))
		return { type: "invalidProperties", properties: keys.filter((key) => key !== "name") };
	if (!("name" in patch)) return null;
	const name = typeof patch.name === "string" ? patch.name.trim() : "";
	if (!name || name.length > 80) return { type: "invalidProperties", properties: ["name"] };
	try {
		await trackStatement(
			ctx,
			ctx.db
				.update(folders)
				.set({ name })
				.where(and(eq(folders.id, target.folderId), eq(folders.mailboxId, target.mailbox.id))),
		);
	} catch {
		return { type: "invalidProperties", properties: ["name"], description: "A folder with that name already exists" };
	}
	return null;
}

async function destroyFolder(
	ctx: JmapContext,
	accessible: AccessibleMailbox[],
	id: string,
	removeEmails: boolean,
	written: string[],
): Promise<SetError | null> {
	const target = await resolveFolder(ctx, accessible, id);
	if (!target) return { type: "notFound" };
	if (!target.folderId || target.mailbox.permission !== "full_access") return { type: "forbidden" };
	const inFolder = and(eq(messages.folderId, target.folderId), eq(messages.mailboxId, target.mailbox.id));
	if (removeEmails) {
		// One statement each, between two reads of the log (`trackStatement`): another device's change to one of these
		// emails meanwhile is never counted as this call's own.
		const moved = await trackStatement<{ id: string }>(
			ctx,
			ctx.db.update(messages).set({ status: "trash", folderId: null }).where(inFolder).returning({ id: messages.id }),
		);
		written.push(...moved.map((row) => `email:${row.id}`));
	} else {
		const [inUse] = await ctx.db
			.select({ n: count() })
			.from(messages)
			.where(and(inFolder, isNull(messages.snoozedUntil)));
		if ((inUse?.n ?? 0) > 0) return { type: "mailboxHasEmail" };
		// Snoozed mail stays and leaves the folder with it (`ON DELETE SET NULL`).
		const snoozed = await ctx.db.select({ id: messages.id }).from(messages).where(inFolder);
		written.push(...snoozed.map((row) => `email:${row.id}`));
	}
	await trackStatement(
		ctx,
		ctx.db.delete(folders).where(and(eq(folders.id, target.folderId), eq(folders.mailboxId, target.mailbox.id))),
	);
	return null;
}
