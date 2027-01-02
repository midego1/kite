import { and, eq, ne } from "drizzle-orm";
import { NextResponse } from "next/server";
import { getDb } from "@/db";
import { domains } from "@/db/schema";
import { requireSessionUser } from "@/lib/api/auth";
import { canManageDomains } from "@/lib/auth/admin";
import { getEnv } from "@/lib/cloudflare";
import { assertNoRelatedDomain } from "@/lib/domains/ownership";
import type { DomainPreflightResult } from "@/lib/domains/types";
import { preflightDomain } from "@/lib/domains/preflight";
import { rulesThatWake } from "@/lib/domains/rules-elsewhere";
import { setupDomainSchema } from "@/lib/validators";

/** Whether neither the zone nor a related name is another account's, as the add itself checks before it reads rules. */
async function isOpenTo(env: CloudflareEnv, userId: string, { hostname, zone }: DomainPreflightResult) {
	const db = getDb(env);
	const [claimed] = await db
		.select({ id: domains.id })
		.from(domains)
		.where(and(eq(domains.zoneId, zone.id), ne(domains.userId, userId)))
		.limit(1);
	if (claimed) return false;
	return assertNoRelatedDomain(db, userId, hostname).then(
		() => true,
		() => false,
	);
}

export async function POST(request: Request) {
	const env = getEnv();
	const auth = await requireSessionUser(env, request);
	if (auth.error) return auth.error;
	// The check looks the name up on the install's Cloudflare account, which only domain managers may query.
	if (!canManageDomains(auth.user)) return NextResponse.json({ error: "Forbidden" }, { status: 403 });
	const parsed = setupDomainSchema.safeParse(await request.json());
	if (!parsed.success) {
		return NextResponse.json({ error: parsed.error.flatten() }, { status: 400 });
	}

	try {
		const domain = await preflightDomain(env, parsed.data.hostname);
		// The rules name addresses, so only for a domain this person could add.
		const wakingRules = (await isOpenTo(env, auth.user.id, domain))
			? await rulesThatWake(env, domain.zone.id, domain.hostname)
			: undefined;
		return NextResponse.json({ domain: { ...domain, wakingRules } });
	} catch (error) {
		const message = error instanceof Error ? error.message : "Domain check failed";
		return NextResponse.json({ error: message }, { status: 502 });
	}
}
