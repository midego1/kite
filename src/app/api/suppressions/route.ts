import { NextResponse } from "next/server";
import { requireSessionOrAppUser } from "@/lib/api/auth";
import { hasValidSessionMutationOrigin } from "@/lib/auth/origin";
import { getEnv } from "@/lib/cloudflare";
import { createAuditLog } from "@/lib/mailboxes/audit";
import { listSuppressions, removeSuppression, SuppressionsUnavailableError } from "@/lib/email/suppression";

/**
 * The signed-in user's bounce and complaint list (Settings, Bounced addresses, and the composer's warnings): every
 * address their mail bounced from or was reported as spam by. Empty, with `migrationPending`, before migration 0116.
 * The Mac app's composer reads it too, with an app token that may send (`mail:send`).
 */
export async function GET(request: Request) {
	const env = getEnv();
	const { user, error } = await requireSessionOrAppUser(env, request, "mail:send");
	if (error) return error;
	return NextResponse.json(await listSuppressions(env, user.id));
}

/**
 * Takes one address off the user's own list (`?id=`), so mail to it is sent again without asking. An app token that may
 * send may too; it carries no cookie, so only a browser session is held to the origin check.
 */
export async function DELETE(request: Request) {
	const env = getEnv();
	const auth = await requireSessionOrAppUser(env, request, "mail:send");
	if (auth.error) return auth.error;
	const { user, app } = auth;
	if (!app && !hasValidSessionMutationOrigin(request))
		return NextResponse.json({ error: "Invalid origin" }, { status: 403 });
	const id = new URL(request.url).searchParams.get("id");
	if (!id) return NextResponse.json({ error: "Address required" }, { status: 400 });
	try {
		const address = await removeSuppression(env, user.id, id);
		if (!address) return NextResponse.json({ error: "Address not found" }, { status: 404 });
		await createAuditLog(env, {
			actorUserId: user.id,
			targetUserId: user.id,
			action: "suppression.removed",
			metadata: { suppressionId: id },
		}).catch((cause) => console.error("Audit row for a removed suppression failed", cause));
		return NextResponse.json({ ok: true });
	} catch (cause) {
		if (cause instanceof SuppressionsUnavailableError)
			return NextResponse.json({ error: cause.message, code: "MIGRATION_PENDING" }, { status: 409 });
		throw cause;
	}
}
