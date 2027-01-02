import { isNotNull } from "drizzle-orm";
import type { AppDatabase } from "@/db";
import { domains } from "@/db/schema";
import { missingColumnFromError } from "@/lib/auth/user-lookup-utils";
import { DomainSwitchedOffError, hostnameOf } from "./switched-off-utils";

/**
 * The domains of this install that are switched off (`domains.disabled_at`, migration 0123), usually none. Before the
 * migration every domain is on; any other failure is thrown, since nobody can tell then.
 */
export async function listSwitchedOffDomains(db: AppDatabase): Promise<{ id: string; hostname: string }[]> {
	try {
		return await db
			.select({ id: domains.id, hostname: domains.hostname })
			.from(domains)
			.where(isNotNull(domains.disabledAt));
	} catch (error) {
		if (missingColumnFromError(error) === "disabled_at") return [];
		throw error;
	}
}

/** The hostnames of `listSwitchedOffDomains`, in lower case. */
export async function switchedOffHostnames(db: AppDatabase): Promise<Set<string>> {
	return new Set((await listSwitchedOffDomains(db)).map((domain) => domain.hostname.toLowerCase()));
}

export async function isSwitchedOff(db: AppDatabase, hostname: string): Promise<boolean> {
	return (await switchedOffHostnames(db)).has(hostname.toLowerCase());
}

/**
 * Refuses to send from an address on a domain that is switched off, whichever way the mail would leave (a connected
 * account's own server too). Only that one domain counts: a subdomain with a row of its own has its own switch, and one
 * without a row cannot send at all.
 */
export async function assertSenderDomainOn(db: AppDatabase, fromAddress: string): Promise<void> {
	const hostname = hostnameOf(fromAddress);
	if (await isSwitchedOff(db, hostname)) throw new DomainSwitchedOffError(hostname);
}
