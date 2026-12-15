import { and, eq, ne } from "drizzle-orm";
import type { getDb } from "@/db";
import { mailboxes, users } from "@/db/schema";
import { hashPassword } from "@/lib/auth/password";
import { endAccessStatements } from "@/lib/auth/session";
import { requireStepUp } from "@/lib/auth/step-up";
import { addressChangeNeedsProof } from "@/lib/auth/step-up-utils";
import { emitLifecycleEvent } from "@/lib/modules/lifecycle";

type Db = ReturnType<typeof getDb>;

export async function selectAccountById(db: Db, id: string) {
	const [account] = await db.select().from(users).where(eq(users.id, id)).limit(1);
	return account ?? null;
}

export async function emailBelongsToAnotherAccount(db: Db, accountId: string, email: string) {
	const [account] = await db
		.select({ id: users.id })
		.from(users)
		.where(and(eq(users.email, email), ne(users.id, accountId)))
		.limit(1);
	return !!account;
}

/**
 * Setting someone's password or a new forwarding address hands over their account or their mail, so the acting admin
 * proves it is them first: a stolen admin session alone cannot do either (GHSA-8xf8-rgr9-gjmv).
 */
export async function stepUpForAccountEdit(
	env: CloudflareEnv,
	request: Request,
	actor: { id: string; totpEnabled: boolean },
	account: { forwardingEmail: string | null },
	input: { password?: string | null; forwardingEmail?: string | null },
): Promise<Response | null> {
	if (!input.password && !addressChangeNeedsProof(account.forwardingEmail, input.forwardingEmail)) return null;
	return requireStepUp(env, request, actor);
}

/** The primary admin always stays an enabled admin; only a transfer can move the role. */
export function roleAndStateAfterEdit<Role extends string>(
	account: { isPrimaryAdmin: boolean; role: Role },
	actorIsPrimary: boolean,
	input: { role: Role; disabled: boolean },
): { role: Role | "admin"; disabled: boolean } {
	if (account.isPrimaryAdmin) return { role: "admin", disabled: false };
	return { role: actorIsPrimary ? input.role : account.role, disabled: input.disabled };
}

export async function updateAccountCredentials(
	db: Db,
	id: string,
	input: { email?: string; name: string; password: string | null; disabled?: boolean },
) {
	// A password set here is a reset: in the same batch, whoever held the old one is signed out everywhere and the
	// account's calendar subscription links end. The name and address it replaces are read in the batch too, so two
	// saves at once each compare with what their own write replaced.
	const [beforeRows] = await db.batch([
		db.select({ name: users.name, email: users.email }).from(users).where(eq(users.id, id)).limit(1),
		db
			.update(users)
			.set({
				...(input.email ? { email: input.email.trim().toLowerCase() } : {}),
				name: input.name,
				...(typeof input.disabled === "boolean" ? { disabled: input.disabled } : {}),
				...(input.password ? { passwordHash: hashPassword(input.password) } : {}),
			})
			.where(eq(users.id, id)),
		db
			.update(mailboxes)
			.set({ displayName: input.name })
			.where(and(eq(mailboxes.userId, id), eq(mailboxes.type, "personal"))),
		...(input.password ? await endAccessStatements(db, id) : []),
	]);
	const before = beforeRows[0];
	const email = input.email?.trim().toLowerCase();
	if (before && (before.name !== input.name || (email && before.email !== email)))
		await emitLifecycleEvent({ type: "user.identity_changed", userId: id });
}
