import { getDb } from "@/db";
import { parseEmailAddressParts } from "@/lib/email/address";
import { findSpoofedContact } from "@/lib/agent/auto-read/facts-utils";
import { contactsFor, loadImpersonableContacts, loadTrustedContacts } from "@/lib/agent/auto-read/trusted-contacts";

/**
 * A trusted contact (manually saved, or someone the owner has sent mail to) whose display name
 * this message's From header reuses with a different address. Reads the same bounded, paginated
 * contact lookup automatic reading already uses for every triaged message (`loadTrustedContacts`,
 * `findSpoofedContact`) — not a new check, just reused for the reader. `null` when the message has
 * no display name to compare, or it matches no trusted contact. The caller decides who may see the
 * matched address: it names the mailbox owner's own contact, so only the owner or a full-access
 * viewer gets it back (`getMessageWithBodyForUser`).
 */
export async function findSpoofedSenderContact(
	env: CloudflareEnv,
	userId: string,
	fromAddr: string,
): Promise<string | null> {
	const { name, address } = parseEmailAddressParts(fromAddr);
	if (!name) return null;
	const normalizedAddress = address.trim().toLowerCase();
	const db = getDb(env);
	const trusted = await loadTrustedContacts(db, userId, { address: normalizedAddress, name });
	return findSpoofedContact(normalizedAddress, name, trusted);
}

/**
 * `findSpoofedSenderContact` for many From headers of one owner's mail at once (JMAP's `kite:authWarning`): the
 * owner's contacts are read once, not once per message. Keyed by the From header as given.
 */
export async function findSpoofedSenderContacts(
	env: CloudflareEnv,
	userId: string,
	fromAddrs: readonly string[],
): Promise<Map<string, string | null>> {
	const senders = [...new Set(fromAddrs)].map((fromAddr) => ({ fromAddr, ...parseEmailAddressParts(fromAddr) }));
	const named = senders.filter((sender) => sender.name);
	const loaded = named.length
		? await loadImpersonableContacts(
				env,
				userId,
				named.map((sender) => sender.name ?? ""),
			)
		: { byAddress: [], named: [] };
	return new Map(
		senders.map((sender) => [
			sender.fromAddr,
			sender.name
				? findSpoofedContact(sender.address.trim().toLowerCase(), sender.name, contactsFor(loaded, sender.name))
				: null,
		]),
	);
}
