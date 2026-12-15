import { eq } from "drizzle-orm";
import type { AppDatabase } from "@/db";
import { users } from "@/db/schema";

/**
 * Whether an account exists and is not disabled. Work that sends mail content to an outside address on the
 * account's behalf (account forwarding, webhooks) stops with the account, while its mail is still stored
 * (adapted from Mailflare abdec09c, GHSA-rg7w-93gf-m7vg).
 */
export async function isActiveAccount(db: AppDatabase, userId: string): Promise<boolean> {
	const [account] = await db.select({ disabled: users.disabled }).from(users).where(eq(users.id, userId)).limit(1);
	return Boolean(account && !account.disabled);
}
