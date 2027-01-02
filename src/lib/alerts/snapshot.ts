import { and, count, eq, gt, or, sql } from "drizzle-orm";
import { getDb } from "@/db";
import { missingColumnFromError } from "@/lib/auth/user-lookup-utils";
import { auditLogs, outboundJobs, webhookDeliveries } from "@/db/schema";
import { RECEIVE_GIVEN_UP_ACTION } from "@/lib/email/inbound-queue-utils";
import { backups } from "@/db/schema/backups";
import type { AlertPolicy, AlertSnapshot } from "./alerts-types";
import { getDatabaseSize } from "@/lib/db/size";
import { readRelaySignatureState } from "./relay-signature";

const MINUTE = 60_000;

/**
 * Backups whose copy of the mail files ended lately without all of them, whether it stopped or could not copy some.
 * A row also ends its restore as `completed`; its cursor tells the two apart.
 */
async function incompleteBackups(env: CloudflareEnv, since: Date): Promise<string[]> {
	try {
		const { results } = await env.DB.prepare(
			`SELECT id FROM backups WHERE objects_updated_at > ? AND (objects_status = 'failed' OR (objects_status = 'completed'
			 AND objects_failed > 0 AND coalesce(objects_cursor, '') NOT LIKE '{"run":"restore"%'))`,
		)
			.bind(Math.floor(since.getTime() / 1000))
			.all<{ id: string }>();
		return results.map((row) => row.id);
	} catch (error) {
		// Before migration 0081 no backup has mail files.
		if (missingColumnFromError(error)) return [];
		throw error;
	}
}

/** Select ids, counts and timestamps only; payload and error columns never leave the database. */
export async function collectAlertSnapshot(
	env: CloudflareEnv,
	now: Date,
	initializedAt: number,
	policy: AlertPolicy,
): Promise<AlertSnapshot> {
	const db = getDb(env);
	const at = now.getTime();
	const since = new Date(Math.floor(Math.max(initializedAt, at - policy.windowMinutes * MINUTE) / 1000) * 1000);
	const queuedBefore = new Date(at - policy.stuckQueuedMinutes * MINUTE);
	const sendingBefore = new Date(at - policy.stuckSendingMinutes * MINUTE);

	const [failedBackups, incomplete, [failedSends], [stuck], [exhausted], [givenUp], relaySignature, size] =
		await Promise.all([
			db
				.select({ id: backups.id, completedAt: backups.completedAt })
				.from(backups)
				.where(and(eq(backups.status, "failed"), gt(backups.completedAt, since))),
			incompleteBackups(env, since),
			db
				.select({ total: count() })
				.from(outboundJobs)
				.where(and(eq(outboundJobs.status, "failed"), gt(outboundJobs.updatedAt, since))),
			db
				.select({ total: count() })
				.from(outboundJobs)
				.where(
					or(
						and(
							eq(outboundJobs.status, "queued"),
							sql`coalesce(${outboundJobs.scheduledAt}, ${outboundJobs.createdAt}) < ${Math.floor(queuedBefore.getTime() / 1000)}`,
						),
						and(
							eq(outboundJobs.status, "sending"),
							sql`${outboundJobs.updatedAt} < ${Math.floor(sendingBefore.getTime() / 1000)}`,
						),
					),
				),
			db
				.select({ total: count(), lastAttemptAt: sql<number | null>`max(${webhookDeliveries.lastAttemptAt})` })
				.from(webhookDeliveries)
				.where(and(eq(webhookDeliveries.status, "exhausted"), gt(webhookDeliveries.lastAttemptAt, since))),
			db
				.select({ total: count() })
				.from(auditLogs)
				.where(and(eq(auditLogs.action, RECEIVE_GIVEN_UP_ACTION), gt(auditLogs.createdAt, since))),
			readRelaySignatureState(env).catch(() => ({})),
			getDatabaseSize(env),
		]);

	return {
		failedBackups: failedBackups.map((row) => ({ id: row.id, completedAt: row.completedAt?.getTime() ?? 0 })),
		incompleteBackups: incomplete,
		outboundFailed: failedSends?.total ?? 0,
		outboundStuck: stuck?.total ?? 0,
		inboundGivenUp: givenUp?.total ?? 0,
		webhookExhausted: exhausted?.total ?? 0,
		webhookLastAttemptAt: exhausted?.lastAttemptAt ? Number(exhausted.lastAttemptAt) * 1000 : null,
		relaySignature,
		databaseUsedPercent: size?.limitBytes ? (size.usedBytes / size.limitBytes) * 100 : null,
	};
}
