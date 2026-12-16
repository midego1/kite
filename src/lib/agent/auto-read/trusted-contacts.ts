import { and, asc, eq, gt, inArray, isNotNull, ne, sql } from "drizzle-orm";
import type { AppDatabase } from "@/db";
import { contacts } from "@/db/schema";
import { findSpoofedContact, normalizeDisplayName } from "./facts-utils";
import type { FactsContact } from "./facts-types";

const DISPLAY_NAME_PAGE = 500;

const contactColumns = {
	id: contacts.id,
	email: contacts.email,
	displayName: contacts.displayName,
	source: contacts.source,
};

/** Manual and outbound contacts of the mailbox owner, the namespace mailbox contacts are kept in. */
function trustedOf(ownerUserId: string) {
	return and(eq(contacts.userId, ownerUserId), ne(contacts.source, "inbound"));
}

async function addressMatches(db: AppDatabase, ownerUserId: string, addresses: string[]) {
	if (!addresses.length) return [];
	return db
		.select(contactColumns)
		.from(contacts)
		.where(and(trustedOf(ownerUserId), inArray(sql`lower(trim(${contacts.email}))`, addresses)));
}

/**
 * Pages through every named contact until one matches. Display names are compared after Unicode
 * normalization and case folding, which SQLite's ASCII-only lower() cannot express in a filter.
 */
async function displayNameMatch(db: AppDatabase, ownerUserId: string, senderAddress: string, senderName: string) {
	let after = "";
	for (;;) {
		const page = await db
			.select(contactColumns)
			.from(contacts)
			.where(and(trustedOf(ownerUserId), isNotNull(contacts.displayName), gt(contacts.id, after)))
			.orderBy(asc(contacts.id))
			.limit(DISPLAY_NAME_PAGE);
		const spoofed = findSpoofedContact(senderAddress, senderName, page);
		if (spoofed) return page.filter((contact) => contact.email.trim().toLowerCase() === spoofed).slice(0, 1);
		if (page.length < DISPLAY_NAME_PAGE) return [];
		after = page[page.length - 1].id;
	}
}

/**
 * The name key of `contacts_trusted_name_key_idx` (migration 0121): the display name without spaces and quotes, in
 * ASCII lower case. For a display name of plain printable ASCII, `normalizeDisplayName` changes nothing else, so two
 * such names normalise alike exactly when their keys are equal. The text must stay the index's expression, or SQLite
 * scans instead.
 */
const NAME_KEY_SQL = `lower(replace(replace(replace(replace(display_name, ' ', ''), '"', ''), '''', ''), '\`', ''))`;
/** Trusted named contacts, as both indexes of migration 0121 are partial on (literals, so SQLite can use them). */
const TRUSTED_NAMED_SQL = `user_id = ? AND display_name IS NOT NULL AND source <> 'inbound'`;
/** A display name holding anything but printable ASCII, which only code can normalise (`contacts_trusted_irregular_name_idx`). */
const IRREGULAR_NAME_SQL = `display_name GLOB '*[^ -~]*'`;

type ContactRow = { id: string; email: string; displayName: string | null; source: FactsContact["source"] };

async function rows(env: CloudflareEnv, query: string, ...params: unknown[]): Promise<ContactRow[]> {
	const result = await env.DB.prepare(query)
		.bind(...params)
		.all<ContactRow>();
	return result.results ?? [];
}

/** What `loadImpersonableContacts` read: `contactsFor` orders it for one sender. */
export type ImpersonableContacts = { byAddress: FactsContact[]; named: FactsContact[] };

/**
 * The owner's trusted contacts a display name among `names` can impersonate, for many senders at once: those whose
 * address is such a name (a display name that is an address), and the named ones by id. Read through indexes only:
 * the contacts whose plain-ASCII name has one of the senders' keys, and those whose name holds anything else, never
 * every named contact.
 */
export async function loadImpersonableContacts(
	env: CloudflareEnv,
	ownerUserId: string,
	names: readonly string[],
): Promise<ImpersonableContacts> {
	const normalized = [...new Set(names.map(normalizeDisplayName).filter(Boolean))];
	if (!normalized.length) return { byAddress: [], named: [] };
	const addresses = normalized.filter((name) => name.includes("@"));
	const keys = [...new Set(normalized.map((name) => name.replace(/ /g, "")))];
	const columns = "id, email, display_name AS displayName, source";
	const [byAddress, byKey, irregular] = await Promise.all([
		addresses.length
			? rows(
					env,
					`SELECT ${columns} FROM contacts WHERE user_id = ? AND source <> 'inbound'
					AND email IN (SELECT value FROM json_each(?))`,
					ownerUserId,
					JSON.stringify(addresses),
				)
			: [],
		rows(
			env,
			`SELECT ${columns} FROM contacts WHERE ${TRUSTED_NAMED_SQL} AND ${NAME_KEY_SQL} IN (SELECT value FROM json_each(?))`,
			ownerUserId,
			JSON.stringify(keys),
		),
		rows(env, `SELECT ${columns} FROM contacts WHERE ${TRUSTED_NAMED_SQL} AND ${IRREGULAR_NAME_SQL}`, ownerUserId),
	]);
	const named = [...byKey, ...irregular].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
	const facts = ({ email, displayName, source }: ContactRow): FactsContact => ({ email, displayName, source });
	return { byAddress: byAddress.map(facts), named: named.map(facts) };
}

/**
 * The contacts of `loaded` in the order `loadTrustedContacts` gives them for one sender: the contact whose address is
 * this sender's display name first, then the named ones by id, so `findSpoofedContact` names the same contact as the
 * web reader (the lowest id among those sharing a name) whatever other senders were read with it.
 */
export function contactsFor(loaded: ImpersonableContacts, senderName: string | null): FactsContact[] {
	const name = normalizeDisplayName(senderName);
	return [...loaded.byAddress.filter((contact) => contact.email.trim().toLowerCase() === name), ...loaded.named];
}

/**
 * The owner's trusted contacts that can affect the sender's facts: the sender's own contact, a
 * contact whose address is used as the display name, and the first contact sharing the display name.
 */
export async function loadTrustedContacts(
	db: AppDatabase,
	ownerUserId: string,
	sender: { address: string; name: string | null },
): Promise<FactsContact[]> {
	const name = normalizeDisplayName(sender.name);
	const [byAddress, byName] = await Promise.all([
		addressMatches(db, ownerUserId, [...new Set([sender.address, name].filter(Boolean))]),
		name ? displayNameMatch(db, ownerUserId, sender.address, sender.name ?? "") : [],
	]);
	return [...byAddress, ...byName].map(({ email, displayName, source }) => ({ email, displayName, source }));
}
