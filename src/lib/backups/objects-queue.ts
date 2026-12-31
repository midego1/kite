import { createLogger } from "@/lib/logger.mjs";
import { OBJECTS_LEASE_MS } from "./objects-utils";
import type { BackupObjectsCopyMessage, BackupObjectsMessage, BackupObjectsRestoreMessage } from "./objects-types";

/** How the steps of a copy or a restore get their messages, and how one step never runs out of them. */

const log = createLogger("backups");

type StepMessage = BackupObjectsCopyMessage | BackupObjectsRestoreMessage;

/**
 * How long the message that follows a used up one waits: past the 15 minutes in which Cloudflare ends a delivery, so it
 * never begins a file that the last one is still at, and well before the run counts as interrupted.
 */
const FOLLOW_AFTER_SECONDS = 16 * 60;
/** How often one step may use up a message. A file that stops every worker needs one more, two at most. */
const MAX_ROUNDS = 5;

/** Messages that have one after them in the queue already. */
const followed = new WeakSet<StepMessage>();

export async function enqueue(env: CloudflareEnv, message: BackupObjectsMessage, delaySeconds?: number): Promise<void> {
	await env.OUTBOUND_QUEUE.send(message, delaySeconds ? { delaySeconds } : undefined);
}

/** The same step again, for a delivery that ends without it. Never a second message beside the one that follows it. */
export async function enqueueAgain(env: CloudflareEnv, message: StepMessage, delaySeconds?: number): Promise<void> {
	if (!followed.has(message)) await enqueue(env, message, delaySeconds);
}

/**
 * The run counts as interrupted half an hour after its last sign of life, and the message that follows may need more of
 * that than is left. So the row says that there was one, as long ago as a lease lasts: a later time would hold the step
 * against this very delivery (`heldUntil`).
 */
async function renew(env: CloudflareEnv, { backupId, step }: StepMessage): Promise<void> {
	const at = Math.floor((Date.now() - OBJECTS_LEASE_MS) / 1000);
	await env.DB.prepare(
		`UPDATE backups SET objects_updated_at = ? WHERE id = ? AND objects_updated_at < ?
		 AND objects_status IN ('copying', 'restoring') AND json_extract(objects_cursor, '$.step') = ?`,
	)
		.bind(at, backupId, at, step)
		.run()
		.catch((error: unknown) => log.warn("backup.objects_run_not_renewed", { backupId, step, error }));
}

/**
 * For the last delivery a queue gives a message, before anything else is done: whatever stops it, the step has another
 * message. When the step is done by then, that one is dropped.
 */
export async function enqueueNext(env: CloudflareEnv, message: StepMessage): Promise<void> {
	const round = (message.round ?? 0) + 1;
	const { kind, backupId, step } = message;
	if (round > MAX_ROUNDS) return log.error("backup.objects_step_rounds_used", { backupId, kind, step });
	try {
		await enqueue(env, { ...message, round }, FOLLOW_AFTER_SECONDS);
		followed.add(message);
		await renew(env, message);
	} catch (error) {
		// The step itself may still go well.
		log.warn("backup.objects_step_not_followed", { backupId, kind, step, error });
	}
}
