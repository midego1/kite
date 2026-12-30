import { and, eq, gte } from "drizzle-orm";
import { getDb } from "@/db";
import { mailboxes } from "@/db/schema";
import { externalAccountFolders, externalAccounts } from "@/db/schema/external-accounts";
import { deliverInboundMessage, recoverAgentWork, storedFromRaw } from "@/lib/email/inbound-deliver";
import { completeRawHeaderFields, parseRawHeaders } from "@/lib/email/raw-headers";
import { externalAccountTablesReady } from "@/lib/external-accounts/errors";
import { findPreset } from "@/lib/external-accounts/presets-utils";
import { appendRecentErrors } from "@/lib/external-accounts/recent-errors";
import { externalSyncRefusal } from "@/lib/external-accounts/sync-target";
import { parseExternalRawKey } from "@/lib/external-accounts/sync-utils";
import { recordFetchedMessage } from "@/lib/external-accounts/two-way-store";
import { createLogger } from "@/lib/logger.mjs";
import { externalAuthenticationResults } from "@/lib/spam/authentication-results-utils";
import { assertWholeSince } from "@/lib/backups/restore-job-store";
import { foundOrGone } from "@/lib/storage/out-of-reach";
import type { InboundQueueMessage, InboundQueueSource } from "@/lib/email/inbound";

const logger = createLogger("external-sync");

/**
 * Moves the cursor of the folder the message came from (INBOX or the Spam folder) back to just before it, so the next
 * check fetches it again: delivery refused it for now (the owner's permission or the install switch), and once that
 * is lifted the message arrives instead of being lost; dedupe drops whatever of the rest Kite already has. Only
 * within the same UIDVALIDITY.
 */
async function rewindCursor(env: CloudflareEnv, accountId: string, key: string): Promise<void> {
	const source = parseExternalRawKey(key);
	if (!source) return;
	const { uidValidity, uid } = source;
	await getDb(env)
		.update(externalAccountFolders)
		.set({ lastUid: uid - 1 })
		.where(
			and(
				eq(externalAccountFolders.accountId, accountId),
				source.role === "inbox" ? eq(externalAccountFolders.name, "INBOX") : eq(externalAccountFolders.role, "junk"),
				eq(externalAccountFolders.uidvalidity, uidValidity),
				gte(externalAccountFolders.lastUid, uid),
			),
		);
}

async function noteOnAccount(env: CloudflareEnv, accountId: string, message: string): Promise<void> {
	const now = new Date();
	await getDb(env)
		.update(externalAccounts)
		.set({ recentErrors: appendRecentErrors([message], now), updatedAt: now })
		.where(eq(externalAccounts.id, accountId));
}

/**
 * The resolve half of the inbound pipeline for mail a connected account synced (spec §6.4). The destination is the
 * account's mailbox, while the account exists, its owner may still use connected accounts and still has full access
 * to that mailbox; domain routing, reject rules and account forwarding belong to Kite's own domains and do not apply.
 * The message belongs to the mailbox's owner, as received mail does. A message refused for now is removed from the
 * Mail store and the account's cursor moved back so a later check fetches it again; one whose account is gone is
 * removed. Then it is delivered exactly as received mail is, with a Message-ID check against the mailbox first; mail
 * from the provider's Spam folder always lands in Spam.
 * `finalAttempt` says this delivery is not tried again, and `waiting` that the first quick tries are over and Kite goes
 * on trying; a failure is noted on the account either way.
 */
export async function processExternalInbound(
	env: CloudflareEnv,
	payload: InboundQueueMessage,
	source: InboundQueueSource,
	options: { finalAttempt?: boolean; waiting?: boolean } = {},
): Promise<void> {
	try {
		await deliverExternal(env, payload, source);
	} catch (error) {
		const note = options.finalAttempt
			? "Kite could not deliver a synced message after several tries; it is still at the provider."
			: options.waiting
				? "Kite could not deliver a synced message yet and keeps trying; it is still at the provider."
				: null;
		// Never in the way of the error itself, which is what makes the queue try again.
		if (note)
			await externalAccountTablesReady(env)
				.then((ready) => (ready ? noteOnAccount(env, source.accountId, note) : undefined))
				.catch(() => undefined);
		throw error;
	}
}

async function deliverExternal(env: CloudflareEnv, payload: InboundQueueMessage, source: InboundQueueSource) {
	const key = payload.rawR2Key;
	const since = Date.now();
	if (!(await externalAccountTablesReady(env))) return;
	const db = getDb(env);
	const [account] = await db
		.select({
			id: externalAccounts.id,
			userId: externalAccounts.userId,
			mailboxId: externalAccounts.mailboxId,
			mailboxOwnerId: mailboxes.userId,
			address: externalAccounts.address,
			preset: externalAccounts.preset,
			trustAuthResults: externalAccounts.trustAuthResults,
		})
		.from(externalAccounts)
		.innerJoin(mailboxes, eq(mailboxes.id, externalAccounts.mailboxId))
		.where(eq(externalAccounts.id, source.accountId))
		.limit(1);
	if (!account) {
		// Removed after the message was fetched: nothing receives it any more (spec §6.7). A restore empties the accounts too.
		await assertWholeSince(env, since);
		await env.BUCKET.delete(key);
		return;
	}
	const target = { mailboxId: account.mailboxId, userId: account.mailboxOwnerId };
	const stored = await storedFromRaw(env, target.mailboxId, key);
	const seen = { accountId: account.id, key, read: source.read === true, starred: source.starred === true };
	if (stored) {
		await recoverAgentWork(env, target, stored, undefined);
		await recordFetchedMessage(env, { ...seen, messageId: stored });
		return;
	}
	const refusal = await externalSyncRefusal(env, account);
	if (refusal) {
		await assertWholeSince(env, since);
		logger.warn("external.sync.refused_at_delivery", { accountId: account.id, reason: refusal });
		await rewindCursor(env, account.id, key);
		await env.BUCKET.delete(key);
		return;
	}
	const object = await foundOrGone(env, key, () => env.BUCKET.get(key));
	if (!object) {
		console.error(`Missing R2 object: ${key}`);
		return;
	}
	const raw = await object.arrayBuffer();
	const authservId = account.trustAuthResults ? (findPreset(account.preset)?.authservId ?? null) : null;
	const outcome = await deliverInboundMessage(env, {
		target,
		from: payload.from,
		to: account.address,
		rawR2Key: key,
		raw,
		deliveredAddress: account.address,
		headers: Object.fromEntries([...parseRawHeaders(raw)].map(([name, values]) => [name, values[0] ?? ""])),
		authenticationResults: externalAuthenticationResults(completeRawHeaderFields(raw), authservId),
		external: {
			accountId: account.id,
			read: source.read === true,
			starred: source.starred === true,
			// The run wrote the key, so it says which folder the message came from; Spam-folder mail is filed as spam.
			junk: parseExternalRawKey(key)?.role === "junk",
		},
		heldSince: payload.heldSince,
	});
	if (outcome.delivered) {
		await recordFetchedMessage(env, { ...seen, messageId: outcome.messageId });
		return;
	}
	if (outcome.reason === "duplicate") {
		logger.info("external.sync.duplicate_dropped", { accountId: account.id, duplicateOf: outcome.duplicateOf });
		// The same message at a new UID (a rebuilt folder, moved back into the Inbox): two-way sync follows it there.
		await recordFetchedMessage(env, { ...seen, messageId: outcome.duplicateOf });
	}
	if (outcome.reason === "attachment_limit" || outcome.reason === "unparseable")
		await noteOnAccount(env, account.id, `Kite did not deliver a message: ${outcome.detail}`);
}
