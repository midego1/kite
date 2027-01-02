import { NextResponse } from "next/server";
import { hasAdminAccount } from "@/lib/auth/setup";
import { requireSetupToken } from "@/lib/auth/setup-token";
import { getEnv } from "@/lib/cloudflare";
import { preflightDomain } from "@/lib/domains/preflight";
import { mxRecordViews } from "@/lib/domains/mx-conflict";
import { listConflictingMxRecords } from "@/lib/domains/mx-records";
import { rulesThatWake } from "@/lib/domains/rules-elsewhere";
import { setupDomainSchema } from "@/lib/validators";
import { readJsonBody } from "@/lib/http/request";
import { RequestBodyTooLargeError } from "@/lib/http/errors";

/** The MX records of another mail service on the domain, which the account step shows before it may replace them,
 * and the old rules that work again once Email Routing is on. */
export async function POST(request: Request) {
	const env = getEnv();
	const tokenRejection = requireSetupToken(env, request);
	if (tokenRejection) return tokenRejection;
	if (await hasAdminAccount(env)) {
		return NextResponse.json({ error: "Initial setup is already complete" }, { status: 403 });
	}

	let body: unknown;
	try {
		body = await readJsonBody(request, 16 * 1024);
	} catch (error) {
		const status = error instanceof RequestBodyTooLargeError ? 413 : 400;
		return NextResponse.json({ error: "Invalid MX check request" }, { status });
	}

	const parsed = setupDomainSchema.safeParse(body);
	if (!parsed.success) {
		return NextResponse.json({ error: parsed.error.flatten() }, { status: 400 });
	}

	try {
		const domain = await preflightDomain(env, parsed.data.hostname);
		const [records, wakingRules] = await Promise.all([
			listConflictingMxRecords(env, domain.zone.id, domain.hostname),
			rulesThatWake(env, domain.zone.id, domain.hostname),
		]);
		return NextResponse.json({ records: mxRecordViews(records), wakingRules });
	} catch (error) {
		const message = error instanceof Error ? error.message : "MX record check failed";
		return NextResponse.json({ error: message }, { status: 502 });
	}
}
