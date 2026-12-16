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
/** Trusted named contacts, as the partial indexes of migrations 0121 and 0122 are (literals, so SQLite can use them). */
const TRUSTED_NAMED_SQL = `user_id = ? AND display_name IS NOT NULL AND source <> 'inbound'`;
/** A display name holding anything but printable ASCII, which only code can normalise. */
const IRREGULAR_NAME_SQL = `display_name GLOB '*[^ -~]*'`;
/** The same test in code: a name SQLite's ASCII `lower()` cannot key, so it gets a stored `name_key` (0122). */
const IRREGULAR_NAME = /[^ -~]/;
/** Unkeyed contacts the check keys per request at most, and per statement. */
const KEY_PER_REQUEST = 5000;
const KEY_PER_STATEMENT = 200;
/** How long a database is read as before 0122 once `contacts.name_key` was found missing. */
const MISSING_COLUMN_RETRY_MS = 60_000;

/** Per database: until when to read as before 0122, once `contacts.name_key` was found missing. */
const nameKeyMissingUntil = new WeakMap<object, number>();

function nameKeyMissing(env: CloudflareEnv): boolean {
	return Date.now() < (nameKeyMissingUntil.get(env.DB) ?? 0);
}

type ContactRow = {
	id: string;
	email: string;
	displayName: string | null;
	source: FactsContact["source"];
	nameKey?: string | null;
};

async function rows(env: CloudflareEnv, query: string, ...params: unknown[]): Promise<ContactRow[]> {
	const result = await env.DB.prepare(query)
		.bind(...params)
		.all<ContactRow>();
	return result.results ?? [];
}

const COLUMNS = "id, email, display_name AS displayName, source";

/**
 * The owner's trusted named contacts whose name normalises like one of `names` (with `keys`, their ASCII name keys),
 * plus those whose irregular name has no stored key yet, which `keyContacts` then keys. Read through the partial
 * indexes of 0121 and 0122 only: once every irregular name is keyed, only contacts that can match are read. Each arm
 * names its index (`INDEXED BY`, safe because the arms run only once 0122 is in): without planner statistics, or with
 * statistics from before 0122, SQLite would otherwise take `contacts_trusted_email_idx` or 0121's irregular-name index
 * for the unkeyed arm and walk every trusted (or every irregular) contact of the owner on every request.
 */
async function namedCandidates(env: CloudflareEnv, ownerUserId: string, names: string[], keys: string[]) {
	if (!nameKeyMissing(env)) {
		try {
			return await rows(
				env,
				`SELECT ${COLUMNS}, name_key AS nameKey FROM contacts INDEXED BY contacts_trusted_name_key_idx
					WHERE ${TRUSTED_NAMED_SQL} AND ${NAME_KEY_SQL} IN (SELECT value FROM json_each(?))
				UNION ALL SELECT ${COLUMNS}, name_key AS nameKey FROM contacts INDEXED BY contacts_trusted_keyed_name_idx
					WHERE ${TRUSTED_NAMED_SQL} AND name_key IS NOT NULL AND name_key IN (SELECT value FROM json_each(?))
				UNION ALL SELECT ${COLUMNS}, NULL AS nameKey FROM contacts INDEXED BY contacts_trusted_unkeyed_name_idx
					WHERE ${TRUSTED_NAMED_SQL} AND name_key IS NULL AND ${IRREGULAR_NAME_SQL}`,
				ownerUserId,
				JSON.stringify(keys),
				ownerUserId,
				JSON.stringify(names),
				ownerUserId,
			);
		} catch (error) {
			if (!/no such column: name_key/i.test(String(error))) throw error;
			nameKeyMissingUntil.set(env.DB, Date.now() + MISSING_COLUMN_RETRY_MS);
		}
	}
	// Before migration 0122: every irregular name is read and normalised in code.
	return rows(
		env,
		`SELECT ${COLUMNS} FROM contacts WHERE ${TRUSTED_NAMED_SQL} AND ${NAME_KEY_SQL} IN (SELECT value FROM json_each(?))
		UNION ALL SELECT ${COLUMNS} FROM contacts WHERE ${TRUSTED_NAMED_SQL} AND ${IRREGULAR_NAME_SQL}`,
		ownerUserId,
		JSON.stringify(keys),
		ownerUserId,
	);
}

/**
 * Stores the normalised name of irregular names read without one, so later requests find them by key. Written only
 * while the display name is still the one it was worked out from and no key was stored meanwhile; a rename clears the
 * key again (trigger `contacts_name_key_reset`). Never fails the read: a contact left unkeyed is read again next time.
 */
async function keyContacts(env: CloudflareEnv, unkeyed: ContactRow[]): Promise<void> {
	const entries = unkeyed
		.slice(0, KEY_PER_REQUEST)
		.map((row) => [row.id, row.displayName, normalizeDisplayName(row.displayName)]);
	if (!entries.length) return;
	const statements = [];
	for (let start = 0; start < entries.length; start += KEY_PER_STATEMENT)
		statements.push(
			env.DB.prepare(
				`UPDATE contacts SET name_key = json_extract(k.value, '$[2]') FROM json_each(?) AS k
				WHERE contacts.id = json_extract(k.value, '$[0]') AND contacts.display_name = json_extract(k.value, '$[1]')
					AND contacts.name_key IS NULL`,
			).bind(JSON.stringify(entries.slice(start, start + KEY_PER_STATEMENT))),
		);
	try {
		await env.DB.batch(statements);
	} catch (error) {
		console.warn("contacts.name_key_write_failed", error);
	}
}

/** What `loadImpersonableContacts` read: `contactsFor` orders it for one sender. */
export type ImpersonableContacts = { byAddress: FactsContact[]; named: FactsContact[] };

/**
 * The owner's trusted contacts a display name among `names` can impersonate, for many senders at once: those whose
 * address is such a name (a display name that is an address, compared as the web reader does, `lower(trim(email))`),
 * and the named ones by id. Read through indexes only, never every named contact: by address, by the ASCII name key,
 * by the stored key of irregular names, and the irregular names not keyed yet, which it keys.
 */
export async function loadImpersonableContacts(
	env: CloudflareEnv,
	ownerUserId: string,
	names: readonly string[],
): Promise<ImpersonableContacts> {
	const normalized = [...new Set(names.map(normalizeDisplayName).filter(Boolean))];
	if (!normalized.length) return { byAddress: [], named: [] };
	const addresses = normalized.filter((name) => name.includes("@"));
	// A name of printable ASCII normalises to itself, so only such a sender name can equal one through the ASCII key; any
	// other is found by the stored key, which also holds what irregular names normalise to.
	const keys = [
		...new Set(normalized.filter((name) => !IRREGULAR_NAME.test(name)).map((name) => name.replace(/ /g, ""))),
	];
	const [byAddress, candidates] = await Promise.all([
		addresses.length
			? rows(
					env,
					`SELECT ${COLUMNS} FROM contacts WHERE user_id = ? AND source <> 'inbound'
					AND lower(trim(email)) IN (SELECT value FROM json_each(?))`,
					ownerUserId,
					JSON.stringify(addresses),
				)
			: [],
		namedCandidates(env, ownerUserId, normalized, keys),
	]);
	const unkeyed = candidates.filter(
		(row) => row.nameKey === null && row.displayName !== null && IRREGULAR_NAME.test(row.displayName),
	);
	if (unkeyed.length && !nameKeyMissing(env)) await keyContacts(env, unkeyed);
	const named = [...new Map(candidates.map((row) => [row.id, row])).values()].sort((a, b) =>
		a.id < b.id ? -1 : a.id > b.id ? 1 : 0,
	);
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
