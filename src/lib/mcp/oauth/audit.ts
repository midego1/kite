import { getAuthActivityMetadata } from "@/lib/auth/activity";
import { createAuditLog } from "@/lib/mailboxes/audit";
import { deleteGrant } from "./store";
import { APP_SIGNED_IN_ACTION, APP_SIGNED_OUT_ACTION, type AppSignOutReason } from "./audit-actions";
import { resourceKindOf } from "./utils";

type AuditContext = {
	/** The request that caused it: its device and place are recorded, as for a sign-in. */
	request?: Request;
	/** Who acted, when not the account itself. */
	actorUserId?: string;
};

async function writeAppAudit(
	env: CloudflareEnv,
	action: string,
	userId: string,
	details: Record<string, unknown>,
	context: AuditContext,
) {
	try {
		await createAuditLog(env, {
			actorUserId: context.actorUserId ?? userId,
			targetUserId: userId,
			action,
			metadata: { ...(context.request ? getAuthActivityMetadata(context.request) : {}), ...details },
		});
	} catch {
		// Signing in or out must not fail because the audit log is unavailable.
	}
}

/** Records a new app sign-in (a grant for the app resource); MCP grants are not app sign-ins. */
export async function auditAppSignIn(
	env: CloudflareEnv,
	grant: { userId: string; resource: string; keyId: string; clientName: string; scopes: readonly string[] },
	context: AuditContext = {},
): Promise<void> {
	if (resourceKindOf(grant.resource) !== "app") return;
	await writeAppAudit(
		env,
		APP_SIGNED_IN_ACTION,
		grant.userId,
		{ appName: grant.clientName, keyId: grant.keyId, scopes: [...grant.scopes] },
		context,
	);
}

/**
 * Revokes a grant (`deleteGrant`) and, for an app sign-in, records why. Only the revocation that removed the grant
 * records it, so two at once write one row. A password change, a two-step change or an admin reset ends app sign-ins
 * with every other credential in its own batch, without this, so it writes no row per app.
 */
export async function revokeGrant(
	env: CloudflareEnv,
	keyId: string,
	reason: AppSignOutReason,
	context: AuditContext = {},
): Promise<boolean> {
	const grant = await deleteGrant(env, keyId);
	if (!grant) return false;
	if (resourceKindOf(grant.resource) === "app")
		await writeAppAudit(
			env,
			APP_SIGNED_OUT_ACTION,
			grant.userId,
			{ appName: grant.clientName, keyId, scopes: grant.scopes, reason },
			context,
		);
	return true;
}
