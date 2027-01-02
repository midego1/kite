import { getDb } from "@/db";
import { getEmailAddressList, normalizeEmailAddress } from "@/lib/email/address";
import { MimeLimitError, parseRawMime } from "@/lib/email/parse";
import { getMailboxDomainAddresses } from "@/lib/mailboxes/domain-addresses";
import { getMailboxAccessLevel } from "@/lib/mailboxes/access";
import { foundOrGone } from "@/lib/storage/out-of-reach";
import type { AgentToolContext } from "./types";
import type { messages } from "@/db/schema";

export async function getReplyRecipients(
	context: AgentToolContext,
	source: typeof messages.$inferSelect,
	replyAll: boolean,
) {
	let recipient = normalizeEmailAddress(context.replyTo ?? source.fromAddr);
	const rawKey = source.rawR2Key;
	if (rawKey && !context.replyTo) {
		// Its Reply-To decides who gets the answer, so a raw message that is out of reach stops the draft.
		const object = await foundOrGone(context.env, rawKey, () => context.env.BUCKET.get(rawKey));
		if (object) {
			// The bounded parser: the stored raw message is whatever the sender wrote, and mail stored before the limits
			// existed may be over them. Then the reply goes to the row's From.
			const parsed = await parseRawMime(await object.arrayBuffer()).catch((error: unknown) => {
				if (error instanceof MimeLimitError) return null;
				throw error;
			});
			const replyTo = getEmailAddressList(parsed?.replyTo).at(0);
			if (replyTo) recipient = replyTo;
		}
	}
	if (!recipient.includes("@")) throw new Error("Source has no reply address");
	const access = await getMailboxAccessLevel(getDb(context.env), context.user, context.mailboxId);
	if (!access) throw new Error("Mailbox not found");
	const ownAddresses = new Set(await getMailboxDomainAddresses(getDb(context.env), access.mailbox));
	if (ownAddresses.has(recipient)) throw new Error("Cannot draft a reply to this mailbox");
	const cc = replyAll
		? [...new Set([...getEmailAddressList(source.toAddr), ...getEmailAddressList(source.ccAddr)])]
				.filter((address) => !ownAddresses.has(address) && address !== recipient)
				.join(", ")
		: "";
	return { to: recipient, cc };
}
