import { and, eq } from "drizzle-orm";
import type { AppDatabase } from "@/db";
import { domains, mailboxAccess, mailboxes } from "@/db/schema";
import type { SessionUser } from "@/lib/auth/types";
import type { MailboxAccessLevel, MailboxPermission } from "./types";

const permissionRank: Record<MailboxPermission, number> = {
	read_only: 1,
	send_on_behalf: 2,
	send_as: 3,
	full_access: 4,
};

export function hasMailboxPermission(permission: MailboxPermission, required: MailboxPermission): boolean {
	return permissionRank[permission] >= permissionRank[required];
}

export async function getMailboxAccessLevel(
	db: AppDatabase,
	user: Pick<SessionUser, "id" | "role">,
	mailboxId: string,
): Promise<MailboxAccessLevel | null> {
	// The mailbox and the user's share of it in one query (mailbox_access is unique per mailbox and user).
	const [row] = await db
		.select({ mailbox: mailboxes, permission: mailboxAccess.permission })
		.from(mailboxes)
		.leftJoin(mailboxAccess, and(eq(mailboxAccess.mailboxId, mailboxes.id), eq(mailboxAccess.userId, user.id)))
		.where(eq(mailboxes.id, mailboxId))
		.limit(1);
	const mailbox = row?.mailbox;
	if (!mailbox || mailbox.disabled) return null;

	const isOwner = mailbox.userId === user.id;
	if (isOwner) return buildAccess(mailbox, "full_access", true);
	if (mailbox.type !== "shared") return null;
	if (row.permission) return buildAccess(mailbox, row.permission, false);

	return null;
}

export async function listAccessibleMailboxes(db: AppDatabase, user: Pick<SessionUser, "id" | "email" | "role">) {
	// Owned and shared mailboxes are read side by side: one round trip instead of two in a row.
	const [ownedRows, sharedRows] = await Promise.all([
		listOwnedMailboxRows(db, user.id),
		listSharedMailboxRows(db, user.id),
	]);
	const owned = ownedRows.map((row) => {
		const { avatarKey, ...mailbox } = row;
		return {
			...mailbox,
			hasAvatar: !!avatarKey,
			permission: "full_access" as MailboxPermission,
			isPrimary: `${row.localPart}@${row.hostname}` === user.email,
		};
	});
	const shared = sharedRows.map((row) => {
		const { avatarKey, ...mailbox } = row;
		return {
			...mailbox,
			hasAvatar: !!avatarKey,
			isPrimary: false,
		};
	});

	return [...owned, ...shared];
}

/** The mailbox fields every accessible-mailbox row carries, with its domain's hostname. */
const MAILBOX_COLUMNS = {
	id: mailboxes.id,
	userId: mailboxes.userId,
	domainId: mailboxes.domainId,
	localPart: mailboxes.localPart,
	displayName: mailboxes.displayName,
	signature: mailboxes.signature,
	autoReplyEnabled: mailboxes.autoReplyEnabled,
	autoReplySubject: mailboxes.autoReplySubject,
	autoReplyBody: mailboxes.autoReplyBody,
	useAllDomains: mailboxes.useAllDomains,
	avatarKey: mailboxes.avatarKey,
	type: mailboxes.type,
	disabled: mailboxes.disabled,
	createdAt: mailboxes.createdAt,
	hostname: domains.hostname,
};

function listOwnedMailboxRows(db: AppDatabase, userId: string) {
	return db
		.select(MAILBOX_COLUMNS)
		.from(mailboxes)
		.innerJoin(domains, eq(mailboxes.domainId, domains.id))
		.where(and(eq(mailboxes.userId, userId), eq(mailboxes.disabled, false)));
}

function listSharedMailboxRows(db: AppDatabase, userId: string) {
	return db
		.select({ ...MAILBOX_COLUMNS, permission: mailboxAccess.permission })
		.from(mailboxAccess)
		.innerJoin(mailboxes, eq(mailboxAccess.mailboxId, mailboxes.id))
		.innerJoin(domains, eq(mailboxes.domainId, domains.id))
		.where(and(eq(mailboxAccess.userId, userId), eq(mailboxes.type, "shared"), eq(mailboxes.disabled, false)));
}

export async function listAccessibleMailboxIds(db: AppDatabase, user: Pick<SessionUser, "id" | "email" | "role">) {
	const rows = await listAccessibleMailboxes(db, user);
	return rows.map((row) => row.id);
}

function buildAccess(
	mailbox: MailboxAccessLevel["mailbox"],
	permission: MailboxPermission,
	isOwner: boolean,
): MailboxAccessLevel {
	return {
		mailbox,
		permission,
		isOwner,
		canRead: hasMailboxPermission(permission, "read_only"),
		canSendAs: hasMailboxPermission(permission, "send_as"),
		canSendOnBehalf: hasMailboxPermission(permission, "send_on_behalf"),
		canManage: hasMailboxPermission(permission, "full_access"),
	};
}
