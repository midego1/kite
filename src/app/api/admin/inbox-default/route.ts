import { getDb } from "@/db";
import { requireSessionAdmin } from "@/lib/api/auth";
import { isPrimaryAdmin } from "@/lib/auth/admin";
import { hasValidSessionMutationOrigin } from "@/lib/auth/origin";
import { getEnv } from "@/lib/cloudflare";
import { createAuditLog } from "@/lib/mailboxes/audit";
import { readDefaultInboxDesign, saveDefaultInboxDesign } from "@/lib/preferences/default-inbox-design";

const NO_STORE = { "Cache-Control": "no-store" };

/** **Default inbox design for new accounts** (Admin → General), the owner's choice for the whole install. */
export async function GET(request: Request) {
	const env = getEnv();
	const auth = await requireSessionAdmin(env, request, isPrimaryAdmin);
	if (auth.error) return auth.error;
	return Response.json(await readDefaultInboxDesign(getDb(env)), { headers: NO_STORE });
}

export async function PUT(request: Request) {
	const env = getEnv();
	const auth = await requireSessionAdmin(env, request, isPrimaryAdmin);
	if (auth.error) return auth.error;
	if (!hasValidSessionMutationOrigin(request)) return Response.json({ error: "Invalid origin" }, { status: 403 });
	const body = (await request.json().catch(() => null)) as { design?: unknown } | null;
	const design = body?.design;
	if (design !== "classic" && design !== "glass")
		return Response.json({ error: "Send design: classic or glass" }, { status: 400 });
	const db = getDb(env);
	const current = await readDefaultInboxDesign(db);
	if (current.migrationPending)
		return Response.json(
			{ error: "Apply the pending database update first", code: "MIGRATION_PENDING" },
			{ status: 409 },
		);
	await saveDefaultInboxDesign(db, design);
	if (current.design !== design)
		await createAuditLog(env, {
			actorUserId: auth.user.id,
			action: "inbox.default_design_changed",
			metadata: { design },
		});
	return Response.json(await readDefaultInboxDesign(db), { headers: NO_STORE });
}
