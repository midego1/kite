import { and, desc, eq, isNull, lt, notInArray, or } from "drizzle-orm";
import { getDb } from "@/db";
import { inJsonArray } from "@/db/chunk-utils";
import { messageAttachments, messages } from "@/db/schema";
import { driveItems } from "@/db/schema/drive";
import { getAttachmentForUser } from "@/lib/email/attachments";
import { ATTACHMENT_ROW_COLUMNS } from "@/lib/email/attachment-storage";
import { assessOpenedAttachment } from "@/lib/email/attachment-risk-store";
import { newId } from "@/lib/ids";
import { listAccessibleMailboxes } from "@/lib/mailboxes/access";
import type { SessionUser } from "@/lib/auth/types";
import { SCREENING_STATUS } from "@/lib/screener/screener-utils";
import { reachStore } from "@/lib/storage/out-of-reach";
import { driveTypesCondition } from "./categories";
import type { DriveCategory } from "./category-names-utils";
import { getDriveRole } from "./access";
import { toDriveItemDtos } from "./dto";
import { fail, notFound, ok } from "./errors";
import { editableFolder } from "./items";
import { DRIVE_PAGE_SIZE, nextDriveCursor, type DriveCursor } from "./list-utils";
import { driveObjectKey, normalizeDriveName } from "./name-utils";
import { newDriveStore } from "./objects";
import { getQuotaLimit, reserveDriveFile } from "./quota";
import { QUOTA_ERROR } from "./quota-utils";
import { writeDriveChange } from "./revisions";
import { isClientDriveId, judgeSaveClaim } from "./save-claim-utils";
import { normalizeUploadContentType } from "./upload-utils";
import type { DriveAnswer, DriveItemDto, DriveRole } from "./types";

function senderName(from: string): string {
	const named = from.match(/^\s*"?([^"<]+?)"?\s*<[^>]+>\s*$/)?.[1];
	return (named ?? from).trim();
}

/**
 * `GET /api/drive/attachments`: files attached to mail the user can read, received or sent, newest first.
 * Inline images, drafts, trash and spam are left out; the attachment's own id is the item id.
 */
export async function listDriveAttachments(
	env: CloudflareEnv,
	user: SessionUser,
	types: DriveCategory[],
	cursor: DriveCursor | null,
): Promise<DriveAnswer> {
	const db = getDb(env);
	const mailboxIds = (await listAccessibleMailboxes(db, user)).map((mailbox) => mailbox.id);
	const scope = or(
		and(isNull(messages.mailboxId), eq(messages.userId, user.id)),
		inJsonArray(messages.mailboxId, mailboxIds),
	);
	const at = cursor ? new Date(cursor.at * 1000) : null;
	const rows = await db
		.select({
			attachment: ATTACHMENT_ROW_COLUMNS,
			messageId: messages.id,
			mailboxId: messages.mailboxId,
			subject: messages.subject,
			from: messages.fromAddr,
			direction: messages.direction,
			date: messages.createdAt,
		})
		.from(messageAttachments)
		.innerJoin(messages, eq(messageAttachments.messageId, messages.id))
		.where(
			and(
				scope,
				eq(messageAttachments.disposition, "attachment"),
				notInArray(messages.status, ["draft", "trash", "spam", SCREENING_STATUS]),
				types.length
					? driveTypesCondition(types, {
							contentType: messageAttachments.contentType,
							name: messageAttachments.filename,
						})
					: undefined,
				at && cursor
					? or(lt(messages.createdAt, at), and(eq(messages.createdAt, at), lt(messageAttachments.id, cursor.id)))
					: undefined,
			),
		)
		.orderBy(desc(messages.createdAt), desc(messageAttachments.id))
		.limit(DRIVE_PAGE_SIZE);
	const items: DriveItemDto[] = rows.map((row) => ({
		id: row.attachment.id,
		kind: "file",
		name: row.attachment.filename,
		size: row.attachment.size,
		contentType: row.attachment.contentType,
		parentId: null,
		ownerId: "",
		ownerName: senderName(row.from),
		role: "view",
		shared: false,
		trashedAt: null,
		updatedAt: row.date.toISOString(),
		source: {
			messageId: row.messageId,
			mailboxId: row.mailboxId,
			subject: row.subject ?? "",
			direction: row.direction,
		},
	}));
	const nextCursor = nextDriveCursor(rows, DRIVE_PAGE_SIZE, (row) => ({
		at: Math.floor(row.date.getTime() / 1000),
		id: row.attachment.id,
	}));
	return ok({ items, nextCursor });
}

/** The attachment and its object when the user may read it, by the same rule as the mail attachment route. */
export async function readableAttachment(env: CloudflareEnv, user: SessionUser, attachmentId: string) {
	const [row] = await getDb(env)
		.select({ messageId: messageAttachments.messageId })
		.from(messageAttachments)
		.where(eq(messageAttachments.id, attachmentId))
		.limit(1);
	return row ? getAttachmentForUser(env, user, row.messageId, attachmentId) : null;
}

/** R2 needs a known length to store a stream; the file bucket takes any stream. */
export function sizedBody(body: ReadableStream, size: number): ReadableStream {
	const Fixed = (globalThis as { FixedLengthStream?: new (length: number) => TransformStream }).FixedLengthStream;
	if (!Fixed) return body;
	const { readable, writable } = new Fixed(size);
	void body.pipeTo(writable).catch(() => undefined);
	return readable;
}

type ReadableAttachment = NonNullable<Awaited<ReturnType<typeof readableAttachment>>>;

/**
 * The same gate as a download: a flagged file is copied (into Drive or a linked folder) only once the user has
 * seen the warning. A refusal cancels the attachment's stream.
 */
export async function attachmentRiskRefusal(
	env: CloudflareEnv,
	source: ReadableAttachment,
	acknowledged: boolean,
): Promise<DriveAnswer | null> {
	const risk = await assessOpenedAttachment(env, source.attachment, source.file);
	if (risk.level === "ok" || acknowledged) return null;
	await source.file.body.cancel().catch(() => undefined);
	return {
		status: 409,
		body: {
			error: "This file is flagged as risky. Review the warning before saving it.",
			code: "ATTACHMENT_RISK",
			risk,
		},
	};
}

type Db = ReturnType<typeof getDb>;

const SAVE_IN_PROGRESS = "This attachment is still being saved. Try again in a moment.";

/**
 * What a client's `id` names (`judgeSaveClaim`): the id to save under, or the answer that settles the request: the
 * file this save already made (`replayed: true`), 409 `SAVE_IN_PROGRESS` while it is still copying, or 409 `ID_TAKEN`.
 * A copy that stopped long ago is removed first, so this request makes it again under the same id.
 */
async function claimSaveId(
	env: CloudflareEnv,
	db: Db,
	user: SessionUser,
	attachmentId: string,
	id: string,
	takeOver = true,
): Promise<{ id: string } | { answer: DriveAnswer }> {
	const [row] = await db.select().from(driveItems).where(eq(driveItems.id, id)).limit(1);
	const role = row ? (await getDriveRole(db, user.id, row, { allowTrashed: true, allowUploading: true })).role : null;
	const claim = judgeSaveClaim(row ?? null, attachmentId, role, new Date());
	if (claim.kind === "free" || !row) return { id };
	if (claim.kind === "replay") {
		const [item] = await toDriveItemDtos(db, [row], () => role as DriveRole);
		return { answer: ok({ item, replayed: true }) };
	}
	if (claim.kind === "taken") return { answer: fail(409, "This file id is already in use", "ID_TAKEN") };
	if (claim.kind === "stale" && takeOver) {
		// Only the row as it was read: a request that took it over meanwhile keeps its own.
		await writeDriveChange(
			env,
			[
				db
					.delete(driveItems)
					.where(
						and(eq(driveItems.id, id), eq(driveItems.status, "uploading"), eq(driveItems.updatedAt, row.updatedAt)),
					),
			],
			{ users: [row.ownerId] },
		);
		return claimSaveId(env, db, user, attachmentId, id, false);
	}
	return { answer: fail(409, SAVE_IN_PROGRESS, "SAVE_IN_PROGRESS") };
}

/**
 * `POST /api/drive/attachments/[id]/save` `{ parentId, name?, acknowledge?, id? }`: copies a readable attachment into
 * a Drive folder the user can edit, as an independent file counted against the folder owner's quota. A flagged file
 * (`attachment-risk.ts`) answers 409 `ATTACHMENT_RISK` unless `acknowledge` is true. With `id` (an app's, PLAN.md S1)
 * the file gets that id and the request is safe to send again: what the id already names answers first
 * (`claimSaveId`), before any other check.
 */
export async function saveAttachmentToDrive(
	env: CloudflareEnv,
	user: SessionUser,
	attachmentId: string,
	body: unknown,
): Promise<DriveAnswer> {
	const value = (body ?? {}) as { parentId?: unknown; name?: unknown; acknowledge?: unknown; id?: unknown };
	if (value.parentId !== undefined && value.parentId !== null && typeof value.parentId !== "string")
		return fail(400, "Invalid folder");
	const db = getDb(env);
	let id = newId("drv");
	const clientId = value.id !== undefined;
	if (clientId) {
		if (!isClientDriveId(value.id))
			return fail(400, "A file id is drv_ followed by 21 to 36 letters, digits, _ or -", "INVALID_ID");
		const claimed = await claimSaveId(env, db, user, attachmentId, value.id);
		if ("answer" in claimed) return claimed.answer;
		id = claimed.id;
	}
	const parentId = (value.parentId as string | null | undefined) || null;
	// The folder is checked before the attachment is opened, so a refusal never leaves its stream unread.
	const ownerId = parentId ? (await editableFolder(db, user.id, parentId)).folder.ownerId : user.id;
	const source = await readableAttachment(env, user, attachmentId);
	if (!source) return notFound();
	const refused = await attachmentRiskRefusal(env, source, value.acknowledge === true);
	if (refused) return refused;
	const store = await newDriveStore(env);
	const now = new Date();
	const size = source.file.size;
	const file = {
		id,
		ownerId,
		parentId,
		name: normalizeDriveName(value.name ?? source.attachment.filename) ?? "Attachment",
		size,
		contentType: normalizeUploadContentType(source.attachment.contentType),
		storeId: store.id,
		objectKey: driveObjectKey(id),
		uploadPartSize: null,
		uploadFingerprint: null,
		uploadExpiresAt: null,
		sourceAttachmentId: attachmentId,
		now,
	};
	let reserved: boolean;
	try {
		reserved = await reserveDriveFile(env, file, await getQuotaLimit(env, ownerId));
	} catch (error) {
		// Two requests with one client id at once: the other one's row won the insert.
		await source.file.body.cancel().catch(() => undefined);
		if (!clientId) throw error;
		const claimed = await claimSaveId(env, db, user, attachmentId, id, false);
		if ("answer" in claimed) return claimed.answer;
		throw error;
	}
	if (!reserved) {
		await source.file.body.cancel().catch(() => undefined);
		return fail(413, QUOTA_ERROR);
	}
	try {
		const httpMetadata = { contentType: file.contentType };
		await reachStore(() => store.bucket.put(file.objectKey, sizedBody(source.file.body, size), { httpMetadata }));
		await writeDriveChange(
			env,
			[db.update(driveItems).set({ status: "ready", updatedAt: new Date() }).where(eq(driveItems.id, id))],
			{ items: [id] },
		);
	} catch (error) {
		// Only this request's row: one that took a stopped copy over under the same id is not this one's to remove.
		const own = and(eq(driveItems.id, id), eq(driveItems.status, "uploading"), eq(driveItems.createdAt, now));
		await writeDriveChange(env, [db.delete(driveItems).where(own)], { users: [ownerId] });
		throw error;
	}
	const [row] = await db.select().from(driveItems).where(eq(driveItems.id, id)).limit(1);
	const [item] = await toDriveItemDtos(db, [row], () => (ownerId === user.id ? "owner" : "edit"));
	return ok({ item }, 201);
}
