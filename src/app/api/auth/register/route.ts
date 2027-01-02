import { NextResponse } from "next/server";
import { eq } from "drizzle-orm";
import { getEnv } from "@/lib/cloudflare";
import { getDb } from "@/db";
import { mailboxes, users } from "@/db/schema";
import { hashPassword } from "@/lib/auth/password";
import { hasAdminAccount } from "@/lib/auth/setup";
import { requireSetupToken } from "@/lib/auth/setup-token";
import { SESSION_COOKIE } from "@/lib/auth/session";
import { newId } from "@/lib/ids";
import { firstRunRegisterSchema, PLUS_TAG_MESSAGE, refusedPlusTag } from "@/lib/validators";
import { addDomainForUser, addSkippedDomainForUser } from "@/lib/domains/service";
import { rollbackDomainProvisioning, withLostRouting } from "@/lib/domains/rollback";
import type { DomainProvisioningChanges } from "@/lib/domains/types";
import { ensureEmailRoutingRuleToWorker, RoutedElsewhereError } from "@/lib/cloudflare-api";
import { ensureMailboxDomainRouting } from "@/lib/mailboxes/domain-addresses";
import { enableScreenerForNewMailbox } from "@/lib/screener/settings";
import { readJsonBody } from "@/lib/http/request";
import { RequestBodyTooLargeError } from "@/lib/http/errors";
import { verifyTurnstileToken } from "@/lib/auth/turnstile";
import type { AddedDomainRouting } from "@/lib/domains/catch-all-types";
import { readRulesElsewhere } from "@/lib/domains/rules-elsewhere";
import { getDomainProvisioningError } from "@/lib/domains/errors";
import { emitLifecycleEvent } from "@/lib/modules/lifecycle";
import { createAuditLog } from "@/lib/mailboxes/audit";
import { setUpDirectUploadsAtInstall } from "@/lib/storage/auto-setup";
import { recordSetupTelemetryChoice } from "@/lib/telemetry/state";
import { TELEMETRY_AUDIT_ACTIONS } from "@/lib/telemetry/telemetry-utils";

/**
 * Setup is complete: only now is the "Usage statistics" switch recorded (and an install id made when it is on).
 * A failure leaves the install undecided, so the owner gets the notice later; it never fails the registration.
 */
async function recordSetupTelemetry(env: CloudflareEnv, userId: string, requested: boolean | undefined) {
	try {
		const decision = await recordSetupTelemetryChoice(env, requested);
		if (decision)
			await createAuditLog(env, { actorUserId: userId, action: TELEMETRY_AUDIT_ACTIONS[decision === "on" ? 0 : 1] });
	} catch (error) {
		console.warn("Could not record the usage statistics choice of the setup", error);
	}
}

export async function POST(request: Request) {
	const env = getEnv();
	const db = getDb(env);
	if (await hasAdminAccount(env)) {
		return NextResponse.json({ error: "Registration is closed after the first account is created" }, { status: 403 });
	}
	const tokenRejection = requireSetupToken(env, request);
	if (tokenRejection) return tokenRejection;

	let body: unknown;
	try {
		body = await readJsonBody(request, 16 * 1024);
	} catch (error) {
		const status = error instanceof RequestBodyTooLargeError ? 413 : 400;
		return NextResponse.json({ error: "Invalid registration request" }, { status });
	}
	const firstRunParsed = firstRunRegisterSchema.safeParse(body);
	if (!firstRunParsed.success) {
		const error = refusedPlusTag(firstRunParsed.error) ? PLUS_TAG_MESSAGE : firstRunParsed.error.flatten();
		return NextResponse.json({ error }, { status: 400 });
	}
	if (!(await verifyTurnstileToken(env, request, (body as Record<string, unknown>).turnstileToken))) {
		return NextResponse.json({ error: "Verification failed. Please try again." }, { status: 400 });
	}

	const domainName = firstRunParsed.data.domain.toLowerCase().trim();
	const username = firstRunParsed.data.username.toLowerCase().trim();
	const email = `${username}@${domainName}`;
	const password = firstRunParsed.data.password;
	const name = username;

	const [existing] = await db.select().from(users).where(eq(users.email, email)).limit(1);
	if (existing) {
		return NextResponse.json({ error: "Email already registered" }, { status: 409 });
	}

	const userId = newId("usr");
	await db.insert(users).values({
		id: userId,
		email,
		resetEmail: firstRunParsed.data.resetEmail,
		passwordHash: hashPassword(password),
		name,
		role: "admin",
		isPrimaryAdmin: true,
	});

	// Tracks what the attempt changed on the Cloudflare zone so a failure can undo
	// precisely that. The DB is not a reliable source for this: the same errors that
	// abort registration (an unmigrated schema, a dead D1 binding) also stop the
	// domain row from ever being written, which is exactly when the orphaned zone
	// config would go unnoticed.
	let changes: DomainProvisioningChanges | null = null;
	let routing: AddedDomainRouting;
	try {
		const added = firstRunParsed.data.skipDns
			? await addSkippedDomainForUser(env, userId, domainName)
			: await addDomainForUser(env, userId, domainName, {
					enableRouting: true,
					enableSending: firstRunParsed.data.enableSending ?? true,
					replaceMxRecords: firstRunParsed.data.confirmedMxRecords,
					replaceCatchAll: firstRunParsed.data.confirmedCatchAll,
				});
		const domain = added.domain;
		changes = added.changes;
		routing = { unroutedAddresses: added.unroutedAddresses, rulesElsewhere: added.rulesElsewhere };
		try {
			await ensureEmailRoutingRuleToWorker(env, domain.zoneId, email, undefined, { newDomain: true });
			changes.createdAddressRules.push(email);
		} catch (error) {
			// A rule of their own sends it elsewhere and stays, which the answer says: first, as it is the owner's address.
			if (!(error instanceof RoutedElsewhereError)) throw error;
			routing.rulesElsewhere = await readRulesElsewhere(env, domain.zoneId, domainName, [email]);
		}
		const mailboxId = newId("mbx");
		await db.insert(mailboxes).values({
			id: mailboxId,
			userId,
			domainId: domain.id,
			localPart: username,
			displayName: username,
		});
		await enableScreenerForNewMailbox(db, mailboxId);
		await ensureMailboxDomainRouting(
			env,
			db,
			{ id: mailboxId, domainId: domain.id, localPart: username, useAllDomains: true },
			undefined,
			{ newDomain: domainName },
		);
	} catch (err) {
		const lost = changes ? await rollbackDomainProvisioning(env, changes) : null;
		try {
			// The domain row cascades with the user.
			await db.delete(users).where(eq(users.id, userId));
		} catch (cleanupError) {
			console.warn("Failed to remove the partial user after registration failure", cleanupError);
		}
		const failure = getDomainProvisioningError(lost ? withLostRouting(err, lost) : err, "Domain setup failed", 502);
		return NextResponse.json(
			{ error: failure.message, code: failure.code, records: failure.records, ...failure.conflict },
			{ status: failure.status },
		);
	}

	await emitLifecycleEvent({ type: "user.created", userId });
	await recordSetupTelemetry(env, userId, firstRunParsed.data.usageStatistics);
	// Direct uploads are on by default on Cloudflare; a refusal never fails registration and shows up as a fix item.
	const directUploads = await setUpDirectUploadsAtInstall(env, { id: userId }, new URL(request.url).origin);

	// `setup=1` tells the login page's first sign-in to open the admin overview's "Get started" checklist
	// instead of the inbox; this request never signs the browser in itself (cleared below).
	const response = NextResponse.json({
		ok: true,
		redirect: "/login?setup=1",
		...(directUploads ? { directUploads } : {}),
		...routing,
	});
	response.headers.set("Cache-Control", "no-store");
	response.cookies.set(SESSION_COOKIE, "", {
		httpOnly: true,
		secure: process.env.NODE_ENV === "production",
		sameSite: "lax",
		path: "/",
		maxAge: 0,
	});
	return response;
}
