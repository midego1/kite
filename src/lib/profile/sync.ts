import { and, eq } from "drizzle-orm";
import type { AppDatabase } from "@/db";
import { contacts, domains, mailboxes, users } from "@/db/schema";
import { getContactId } from "@/lib/contacts/utils";
import { getMailboxDomainAddresses, getMailboxesDomainAddresses } from "@/lib/mailboxes/domain-addresses";
import { emitLifecycleEvent } from "@/lib/modules/lifecycle";
import { tracksAccountIdentity } from "./identity-utils";
import type { PersonalIdentity } from "./sync-types";

export async function syncPersonalIdentity(db: AppDatabase, identity: PersonalIdentity): Promise<void> {
	// The name it replaces is read in the same batch as the write, so two saves at once each compare with their own.
	const [[before]] = await db.batch([
		db.select({ name: users.name }).from(users).where(eq(users.id, identity.userId)).limit(1),
		db.update(users).set({ name: identity.name, avatarKey: identity.avatarKey }).where(eq(users.id, identity.userId)),
	]);
	// Drive lists show the name as the owner of what this user shares.
	if (before && before.name !== identity.name)
		await emitLifecycleEvent({ type: "user.identity_changed", userId: identity.userId });

	const [account] = await db.select({ email: users.email }).from(users).where(eq(users.id, identity.userId)).limit(1);

	const personalMailboxes = await db
		.select({ mailbox: mailboxes, hostname: domains.hostname })
		.from(mailboxes)
		.innerJoin(domains, eq(mailboxes.domainId, domains.id))
		.where(and(eq(mailboxes.userId, identity.userId), eq(mailboxes.type, "personal")));

	for (const { mailbox, hostname } of personalMailboxes) {
		// Only the primary mailbox mirrors the profile. Secondary mailboxes keep
		// the name and avatar they were given.
		const isIdentityMailbox = tracksAccountIdentity(
			{ localPart: mailbox.localPart, hostname, type: mailbox.type },
			account?.email,
		);
		if (isIdentityMailbox) {
			await db
				.update(mailboxes)
				.set({ displayName: identity.name, avatarKey: identity.avatarKey })
				.where(eq(mailboxes.id, mailbox.id));
		}
		const displayName = isIdentityMailbox ? identity.name : (mailbox.displayName ?? identity.name);
		const avatarKey = isIdentityMailbox ? identity.avatarKey : mailbox.avatarKey;

		for (const email of await getMailboxDomainAddresses(db, mailbox)) {
			await db
				.insert(contacts)
				.values({
					id: getContactId(identity.userId, email),
					userId: identity.userId,
					email,
					displayName,
					avatarKey,
					source: "manual",
				})
				.onConflictDoUpdate({
					target: [contacts.userId, contacts.email],
					set: {
						displayName,
						avatarKey,
						source: "manual",
					},
				});
		}
	}
}

export async function getPersonalIdentityForAddress(db: AppDatabase, userId: string, email: string) {
	// The account and its personal mailboxes side by side, then every mailbox's addresses in one round.
	const [[account], personalMailboxes] = await Promise.all([
		db
			.select({ userId: users.id, name: users.name, avatarKey: users.avatarKey })
			.from(users)
			.where(eq(users.id, userId))
			.limit(1),
		db
			.select()
			.from(mailboxes)
			.where(and(eq(mailboxes.userId, userId), eq(mailboxes.type, "personal"))),
	]);
	if (!account) return null;

	const addresses = await getMailboxesDomainAddresses(db, personalMailboxes);
	return personalMailboxes.some((mailbox) => addresses.get(mailbox.id)?.includes(email)) ? account : null;
}
