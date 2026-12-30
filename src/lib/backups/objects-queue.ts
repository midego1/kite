import { createLogger } from "@/lib/logger.mjs";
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
	} catch (error) {
		// The step itself may still go well.
		log.warn("backup.objects_step_not_followed", { backupId, kind, step, error });
	}
}
