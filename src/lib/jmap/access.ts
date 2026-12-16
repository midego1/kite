import { and, eq, inArray } from "drizzle-orm";
import { queryInChunks } from "@/db/chunk-utils";
import { folders, mailboxes } from "@/db/schema";
import { listAccessibleMailboxes } from "@/lib/mailboxes/access";
import { getMailboxDomainAddresses } from "@/lib/mailboxes/domain-addresses";
import type { AccessibleMailbox, JmapContext } from "./types";

/**
 * Every Kite mailbox the key's user can read, in a JMAP-shaped record: its own first, then shared ones, each oldest
 * first, an order of their own because Mailbox `sortOrder` follows it and the queries behind it have none.
 */
export async function listJmapMailboxes(ctx: JmapContext): Promise<AccessibleMailbox[]> {
	const rows = await listAccessibleMailboxes(ctx.db, ctx.auth.user);
	const group = (row: (typeof rows)[number]) => (row.userId === ctx.auth.userId ? 0 : 1);
	return rows
		.filter((row) => !ctx.auth.mailboxIds || ctx.auth.mailboxIds.includes(row.id))
		.sort(
			(a, b) =>
				group(a) - group(b) ||
				a.createdAt.getTime() - b.createdAt.getTime() ||
				(a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
		)
		.map((row) => ({
			id: row.id,
			userId: row.userId,
			localPart: row.localPart,
			hostname: row.hostname,
			displayName: row.displayName,
			permission: row.permission,
			type: row.type,
			isPrimary: row.isPrimary,
		}));
}

export async function listAccessibleMailboxIdSet(ctx: JmapContext): Promise<Set<string>> {
	return new Set((await listJmapMailboxes(ctx)).map((row) => row.id));
}

type JmapFolder = { id: string; name: string; color: string | null };

/** User folders for a set of mailboxes, keyed by mailbox id. */
export async function listFoldersByMailbox(ctx: JmapContext, mailboxIds: string[]): Promise<Map<string, JmapFolder[]>> {
	const result = new Map<string, JmapFolder[]>();
	if (mailboxIds.length === 0) return result;
	const rows = await queryInChunks(mailboxIds, (chunk) =>
		ctx.db
			.select({
				id: folders.id,
				mailboxId: folders.mailboxId,
				name: folders.name,
				color: folders.color,
				colorIsCustom: folders.colorIsCustom,
			})
			.from(folders)
			.where(inArray(folders.mailboxId, chunk)),
	);
	for (const row of rows) {
		const list = result.get(row.mailboxId) ?? [];
		// A colour someone picked (`kite:color`); the default blue is no choice.
		list.push({ id: row.id, name: row.name, color: row.colorIsCustom ? row.color : null });
		result.set(row.mailboxId, list);
	}
	return result;
}

/** Addresses each mailbox may send from, for Identity objects. */
export async function listSendableAddresses(ctx: JmapContext, mailbox: AccessibleMailbox): Promise<string[]> {
	const [row] = await ctx.db
		.select()
		.from(mailboxes)
		.where(and(eq(mailboxes.id, mailbox.id)))
		.limit(1);
	if (!row) return [];
	return getMailboxDomainAddresses(ctx.db, row);
}
