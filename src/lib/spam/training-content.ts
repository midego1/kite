import type { messages } from "@/db/schema";
import { loadBodiesForApps, MessageBodyUnavailableError } from "@/lib/email/bodies";
import { getReputationKeys } from "./analyzers/reputation";
import { buildFingerprint, prepareSpamContent, tokenizeMessage } from "./tokenizer";
import type { ReputationKey } from "./types";

type MessageRow = typeof messages.$inferSelect;

/**
 * What a report on `message` trains: its words and its reputation keys. Its HTML counts too (link hosts, markup), so an
 * offloaded body is read whole; `partial` says that it could not be read now and only the text was used.
 */
export async function trainingContent(env: CloudflareEnv, message: MessageRow) {
	let body: MessageRow & { bodyUnavailable?: true } = message;
	let partial = false;
	try {
		const loaded = await loadBodiesForApps(env, [message]);
		body = loaded.rows[0];
		partial = !!body.bodyUnavailable;
	} catch (error) {
		if (!(error instanceof MessageBodyUnavailableError)) throw error;
		partial = true;
	}
	const parsed = {
		subject: message.subject,
		text: body.textBody,
		html: body.htmlBody,
		messageId: message.providerMessageId,
		fromAddr: message.fromAddr,
		toAddr: message.toAddr,
		ccAddr: message.ccAddr,
		bccAddr: message.bccAddr,
		replyTo: null,
		inReplyTo: message.inReplyTo,
		references: message.references?.split(/\s+/).filter(Boolean) ?? [],
		date: message.createdAt,
		attachments: [],
		bodyCut: false,
	};
	const prepared = prepareSpamContent(parsed);
	const keys: ReputationKey[] = getReputationKeys(parsed, buildFingerprint(parsed, prepared));
	return { tokens: tokenizeMessage(parsed, prepared), keys, partial, asRead: [] };
}
