import { desc, inArray, eq } from "drizzle-orm";
import { alias } from "drizzle-orm/sqlite-core";
import { NextResponse } from "next/server";
import { getDb } from "@/db";
import { auditLogs, users } from "@/db/schema";
import { authorizeActivityRead } from "@/lib/auth/activity-access";
import { MODULE_AUDIT_ACTIONS } from "@/lib/modules/admin-utils";
import { DOMAIN_SWITCH_ACTIONS } from "@/lib/domains/switched-off-utils";
import { TELEMETRY_AUDIT_ACTIONS } from "@/lib/telemetry/telemetry-utils";
import { AGENT_PROVIDER_AUDIT_ACTIONS } from "@/lib/agent/provider-constants";
import { FILES_LEFT_ACTION } from "@/lib/drive/audit-utils";
import { MAIL_FILES_LEFT_ACTION } from "@/lib/email/object-deletes-utils";
import { UNSUBSCRIBE_ONE_CLICK_ACTION } from "@/lib/email/one-click-attempts-utils";
import { APP_SIGNED_IN_ACTION, APP_SIGNED_OUT_ACTION } from "@/lib/mcp/oauth/audit-actions";
import { describeActivity } from "@/lib/auth/activity-rows";

export async function GET(request: Request) {
	const access = await authorizeActivityRead(request);
	if (access.error) return access.error;
	const { env, limit } = access;
	const targetUsers = alias(users, "target_users");
	const rows = await getDb(env)
		.select({
			id: auditLogs.id,
			action: auditLogs.action,
			metadata: auditLogs.metadata,
			createdAt: auditLogs.createdAt,
			actorEmail: users.email,
			targetEmail: targetUsers.email,
		})
		.from(auditLogs)
		.leftJoin(users, eq(users.id, auditLogs.actorUserId))
		.leftJoin(targetUsers, eq(targetUsers.id, auditLogs.targetUserId))
		.where(
			inArray(auditLogs.action, [
				"auth.login",
				"auth.logout",
				"auth.passkey_added",
				"auth.passkey_removed",
				"auth.mfa_reset",
				APP_SIGNED_IN_ACTION,
				APP_SIGNED_OUT_ACTION,
				...MODULE_AUDIT_ACTIONS,
				...DOMAIN_SWITCH_ACTIONS,
				...TELEMETRY_AUDIT_ACTIONS,
				...AGENT_PROVIDER_AUDIT_ACTIONS,
				UNSUBSCRIBE_ONE_CLICK_ACTION,
				FILES_LEFT_ACTION,
				MAIL_FILES_LEFT_ACTION,
			]),
		)
		.orderBy(desc(auditLogs.createdAt))
		.limit(limit);

	return NextResponse.json({ activities: rows.map((row) => ({ ...row, ...describeActivity(row) })) });
}
