import { ne } from "drizzle-orm";
import type { getDb } from "@/db";
import { domains } from "@/db/schema";
import { isRelatedHostname, RELATED_DOMAIN_MESSAGE } from "./ownership-utils";

/** Throws when a parent or subdomain of `hostname` is registered to another account (`isRelatedHostname`). */
export async function assertNoRelatedDomain(
	db: ReturnType<typeof getDb>,
	userId: string,
	hostname: string,
): Promise<void> {
	// Compared here rather than with LIKE: D1 caps a LIKE pattern at 50 bytes, and an install has few domains.
	const others = await db.select({ hostname: domains.hostname }).from(domains).where(ne(domains.userId, userId));
	if (others.some((other) => isRelatedHostname(hostname, other.hostname))) throw new Error(RELATED_DOMAIN_MESSAGE);
}
