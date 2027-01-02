import { eq } from "drizzle-orm";
import { getDb } from "@/db";
import { messages, spamFeedback } from "@/db/schema";
import { getMailboxAccessLevel } from "@/lib/mailboxes/access";
import type { SessionUser } from "@/lib/auth/types";
import { createAuditLog } from "@/lib/mailboxes/audit";
import { learnRestLater } from "./learn-later";
import type { ReputationKey, SpamClassification } from "./types";
import { findMissingRows, saveReceipt } from "./report-receipts";
import type { SpamFeedbackResult } from "./report-receipts-types";
import { trainingStatements } from "./training";
import { trainingContent } from "./training-content";
import { TOKENIZER_VERSION } from "./weights";

/**
 * A value that only exists while the feedback row is as it was read; otherwise it fails the batch. Another report, or the
 * rest of this one learned later, may change what was trained while a report is prepared, and the counts it moves are
 * only right for what it read.
 */
const STILL_TRAINED =
	"CASE WHEN EXISTS (SELECT 1 FROM spam_feedback WHERE message_id = ? AND classification = ? AND training_tokens = ? AND reputation_keys = ?) THEN ? ELSE json('refused') END";

/** What was trained the first time is what a changed report moves. `asRead` is what `STILL_TRAINED` compares. */
function trainedBefore(previous: typeof spamFeedback.$inferSelect) {
	const { messageId, classification, trainingTokens, reputationKeys } = previous;
	return {
		tokens: JSON.parse(trainingTokens) as string[],
		keys: JSON.parse(reputationKeys) as ReputationKey[],
		partial: false,
		asRead: [messageId, classification, trainingTokens, reputationKeys],
	};
}

/** False when `STILL_TRAINED` refused the batch, so nothing was written and the report has to be prepared again. */
async function runUnlessRefused(env: CloudflareEnv, statements: D1PreparedStatement[]): Promise<boolean> {
	try {
		await env.DB.batch(statements);
		return true;
	} catch (error) {
		if (/malformed JSON/i.test(error instanceof Error ? error.message : String(error))) return false;
		throw error;
	}
}

export async function applySpamFeedback(
	env: CloudflareEnv,
	user: SessionUser,
	messageId: string,
	classification: SpamClassification,
): Promise<boolean> {
	return (await applySpamFeedbackWithReceipt(env, user, messageId, classification)) !== null;
}

/**
 * Records the classification, trains on it and files the message under it, and saves the receipt that
 * lets an undo take all of that back. Null when the message cannot be classified by this user.
 */
export async function applySpamFeedbackWithReceipt(
	env: CloudflareEnv,
	user: SessionUser,
	messageId: string,
	classification: SpamClassification,
): Promise<SpamFeedbackResult | null> {
	const db = getDb(env);
	const [message] = await db.select().from(messages).where(eq(messages.id, messageId)).limit(1);
	if (!message?.mailboxId || message.direction !== "inbound") return null;
	const access = await getMailboxAccessLevel(db, user, message.mailboxId);
	if (!access?.canManage) return null;
	const [previous] = await db.select().from(spamFeedback).where(eq(spamFeedback.messageId, messageId)).limit(1);
	const status = classification === "ham" ? "received" : "spam";
	const place = { previousStatus: message.status, previousFolderId: message.folderId ?? null };
	if (previous?.classification === classification) {
		await db.update(messages).set({ status, folderId: null }).where(eq(messages.id, messageId));
		const receiptId = await saveReceipt(env, {
			messageId,
			mailboxId: message.mailboxId,
			actorUserId: user.id,
			classification,
			previousClassification: classification,
			trained: false,
			createdTokens: [],
			createdKeys: [],
			...place,
			extras: {},
		});
		return { receiptId, ...place };
	}

	const content = previous ? trainedBefore(previous) : await trainingContent(env, message);
	const { tokens, keys } = content;
	const now = Math.floor(Date.now() / 1000);
	const statements: D1PreparedStatement[] = [];
	const missing = await findMissingRows(env, message.mailboxId, tokens, keys);
	const addCounts = (target: SpamClassification, direction: 1 | -1) =>
		statements.push(...trainingStatements(env, message.mailboxId!, tokens, keys, target, direction, now));
	if (previous) addCounts(previous.classification, -1);
	addCounts(classification, 1);
	statements.push(
		env.DB.prepare(
			`INSERT INTO spam_feedback (message_id, mailbox_id, actor_user_id, classification, training_tokens, reputation_keys, tokenizer_version, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ${previous ? STILL_TRAINED : "?"}) ON CONFLICT(message_id) DO UPDATE SET actor_user_id = excluded.actor_user_id, classification = excluded.classification, updated_at = excluded.updated_at`,
		).bind(
			messageId,
			message.mailboxId,
			user.id,
			classification,
			JSON.stringify(tokens),
			JSON.stringify(keys),
			TOKENIZER_VERSION,
			now,
			...content.asRead,
			now,
		),
	);
	statements.push(
		env.DB.prepare("UPDATE messages SET status = ?, folder_id = NULL WHERE id = ?").bind(status, messageId),
	);
	if (!(await runUnlessRefused(env, statements)))
		return applySpamFeedbackWithReceipt(env, user, messageId, classification);
	if (content.partial) await learnRestLater(env, messageId);
	await createAuditLog(env, {
		actorUserId: user.id,
		mailboxId: message.mailboxId,
		messageId,
		action: "email.spam_feedback",
		metadata: { classification },
	});
	const receiptId = await saveReceipt(env, {
		messageId,
		mailboxId: message.mailboxId,
		actorUserId: user.id,
		classification,
		previousClassification: previous?.classification ?? null,
		trained: true,
		createdTokens: missing.tokens,
		createdKeys: missing.keys,
		...place,
		extras: { previousActor: previous?.actorUserId ?? null },
	});
	return { receiptId, ...place };
}
