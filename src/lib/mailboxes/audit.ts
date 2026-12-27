import { getDb, type AppDatabase } from "@/db";
import { auditLogs } from "@/db/schema";
import { newId } from "@/lib/ids";
import { chunkArray } from "@/db/chunk-utils";
import type { AuditLogInput } from "./types";

export async function createAuditLog(env: Pick<CloudflareEnv, "DB">, input: AuditLogInput): Promise<void> {
	const db = getDb(env);
	await db.insert(auditLogs).values(auditLogRow(input));
}

/** Eight bound values per row, so twelve rows stay under D1's 100-parameter limit. */
const AUDIT_LOG_ROWS_PER_INSERT = 12;

function auditLogRow(input: AuditLogInput) {
	return {
		id: newId("aud"),
		actorUserId: input.actorUserId ?? null,
		targetUserId: input.targetUserId ?? null,
		mailboxId: input.mailboxId ?? null,
		messageId: input.messageId ?? null,
		action: input.action,
		metadata: input.metadata ? JSON.stringify(input.metadata) : null,
	};
}

/** The inserts of `inputs`, for a batch that writes them together with what they record. */
export function auditLogInserts(db: AppDatabase, inputs: AuditLogInput[]) {
	return chunkArray(inputs, AUDIT_LOG_ROWS_PER_INSERT).map((chunk) =>
		db.insert(auditLogs).values(chunk.map(auditLogRow)),
	);
}

export async function createAuditLogs(env: CloudflareEnv, inputs: AuditLogInput[]): Promise<void> {
	for (const insert of auditLogInserts(getDb(env), inputs)) await insert;
}
