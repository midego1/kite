import { eq } from "drizzle-orm";
import { getDb } from "@/db";
import { messages, spamFeedback } from "@/db/schema";
import { nextRoundDelaySeconds, SEND_WAIT_LIMIT_MS } from "@/lib/email/queue-wait-utils";
import { createLogger } from "@/lib/logger.mjs";
import { learnRestMessage, type LearnRestMessage } from "./learn-later-utils";
import { findMissingRows, rowsCreatedLater } from "./report-receipts";
import { trainingContent } from "./training-content";
import { trainingStatements } from "./training";
import type { ReputationKey } from "./types";

const log = createLogger("spam");

/** Asks for the rest of a report's training once the HTML can be read. It never fails the report, which stands. */
export async function learnRestLater(env: CloudflareEnv, messageId: string): Promise<void> {
	const now = Date.now();
	try {
		await env.OUTBOUND_QUEUE.send(learnRestMessage(messageId, now), { delaySeconds: nextRoundDelaySeconds(0) });
	} catch (error) {
		log.warn("spam.learn_rest_not_queued", { messageId, error });
	}
}

/**
 * Adds what the report did not learn yet, under the classification that stands now. The first statement fails the
 * batch when the report was changed or undone meanwhile, and the feedback row lists every word that was counted, so
 * running this twice adds nothing and an undo takes all of it back, with the rows this creates. True while the HTML still cannot be read.
 */
async function learnRest(env: CloudflareEnv, messageId: string): Promise<boolean> {
	const db = getDb(env);
	const [feedback] = await db.select().from(spamFeedback).where(eq(spamFeedback.messageId, messageId)).limit(1);
	const [message] = feedback ? await db.select().from(messages).where(eq(messages.id, messageId)).limit(1) : [];
	if (!feedback || !message) return false;
	const content = await trainingContent(env, message);
	if (content.partial) return true;
	const knownTokens = JSON.parse(feedback.trainingTokens) as string[];
	const knownKeys = JSON.parse(feedback.reputationKeys) as ReputationKey[];
	const tokens = content.tokens.filter((token) => !knownTokens.includes(token));
	const keys = content.keys.filter((item) => !knownKeys.some((old) => old.type === item.type && old.key === item.key));
	if (!tokens.length && !keys.length) return false;
	const now = Math.floor(Date.now() / 1000);
	const missing = await findMissingRows(env, feedback.mailboxId, tokens, keys);
	await env.DB.batch([
		env.DB.prepare(
			"SELECT json(CASE WHEN EXISTS (SELECT 1 FROM spam_feedback WHERE message_id = ? AND classification = ? AND training_tokens = ? AND reputation_keys = ?) THEN '{}' ELSE 'refused' END)",
		).bind(messageId, feedback.classification, feedback.trainingTokens, feedback.reputationKeys),
		...trainingStatements(env, feedback.mailboxId, tokens, keys, feedback.classification, 1, now),
		env.DB.prepare(
			"UPDATE spam_feedback SET training_tokens = ?, reputation_keys = ?, updated_at = ? WHERE message_id = ?",
		).bind(JSON.stringify([...knownTokens, ...tokens]), JSON.stringify([...knownKeys, ...keys]), now, messageId),
		...(await rowsCreatedLater(env, messageId, missing)),
	]);
	return false;
}

/** One `spam.learn_rest` queue message; it waits as long as mail to send does, then the report keeps what it learned. */
export async function runLearnRestMessage(env: CloudflareEnv, message: LearnRestMessage): Promise<void> {
	if (!(await learnRest(env, message.messageId))) return;
	const waited = Date.now() - message.since;
	if (waited >= SEND_WAIT_LIMIT_MS) return void log.warn("spam.learn_rest_given_up", { messageId: message.messageId });
	await env.OUTBOUND_QUEUE.send(message, { delaySeconds: nextRoundDelaySeconds(waited) });
}
