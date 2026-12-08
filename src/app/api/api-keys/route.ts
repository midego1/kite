import { NextResponse } from "next/server";
import { and, eq, inArray, notInArray } from "drizzle-orm";
import { z } from "zod";
import { getEnv } from "@/lib/cloudflare";
import { getDb } from "@/db";
import { agentSendApprovals, apiKeys, mcpKeyMailboxes } from "@/db/schema";
import { requireSessionUser } from "@/lib/api/auth";
import { generateApiKey, parseScopes, scopesToJson } from "@/lib/api-keys";
import { API_KEY_MAX_MAILBOXES } from "@/lib/api/scopes";
import { creatableKeyScopes, keyScopesNeedMailbox, refuseDisabledKeyScopes } from "@/lib/modules/key-scopes";
import { newId } from "@/lib/ids";
import { getMailboxAccessLevel } from "@/lib/mailboxes/access";
import { hasValidSessionMutationOrigin } from "@/lib/auth/origin";
import { requireStepUp } from "@/lib/auth/step-up";

const createKeySchema = z.object({
	name: z.string().trim().min(1).max(100),
	scopes: z.array(z.enum(creatableKeyScopes("api"))).min(1),
	mailboxIds: z.array(z.string().min(1)).max(API_KEY_MAX_MAILBOXES),
});

export async function GET(request: Request) {
	const env = getEnv();
	const { user, error } = await requireSessionUser(env, request);
	if (error) return error;
	const db = getDb(env);
	const rows = await db
		.select({
			id: apiKeys.id,
			name: apiKeys.name,
			prefix: apiKeys.prefix,
			kind: apiKeys.kind,
			mailboxScopeEnabled: apiKeys.mailboxScopeEnabled,
			scopes: apiKeys.scopes,
			createdAt: apiKeys.createdAt,
			lastUsedAt: apiKeys.lastUsedAt,
		})
		.from(apiKeys)
		// Apps connected with OAuth are listed and revoked under Settings → MCP apps, the calendar subscription link
		// on the calendar itself.
		.where(and(eq(apiKeys.userId, user.id), notInArray(apiKeys.kind, ["oauth", "calendar_feed"])));
	const keyIds = rows.map((row) => row.id);
	const allowed = keyIds.length
		? await db.select().from(mcpKeyMailboxes).where(inArray(mcpKeyMailboxes.keyId, keyIds))
		: [];
	return NextResponse.json({
		apiKeys: rows
			.filter((row) => !parseScopes(row.scopes).some((scope) => ["domains", "accounts", "mailboxes"].includes(scope)))
			.map((row) => ({
				...row,
				mailboxIds: allowed.filter((item) => item.keyId === row.id).map((item) => item.mailboxId),
			})),
	});
}

export async function POST(request: Request) {
	const env = getEnv();
	const { user, error } = await requireSessionUser(env, request);
	if (error) return error;
	if (!hasValidSessionMutationOrigin(request)) return NextResponse.json({ error: "Invalid origin" }, { status: 403 });
	const parsed = createKeySchema.safeParse(await request.json().catch(() => null));
	if (!parsed.success) {
		return NextResponse.json({ error: parsed.error.flatten() }, { status: 400 });
	}

	const disabled = await refuseDisabledKeyScopes(env, user, "api", parsed.data.scopes);
	if (disabled) return disabled;

	const { fullKey, prefix, hash } = generateApiKey();
	const db = getDb(env);
	const mailboxIds = [...new Set(parsed.data.mailboxIds)];
	if (!mailboxIds.length && keyScopesNeedMailbox("api", parsed.data.scopes))
		return NextResponse.json({ error: "Choose a mailbox for mail permissions" }, { status: 400 });
	for (const mailboxId of mailboxIds)
		if (!(await getMailboxAccessLevel(db, user, mailboxId))?.canRead)
			return NextResponse.json({ error: "Mailbox not found" }, { status: 403 });
	// A new key outlives this session, so the person proves it is them first (GHSA-rg7w-93gf-m7vg).
	const stepUp = await requireStepUp(env, request, user);
	if (stepUp) return stepUp;
	const id = newId("key");
	await db.insert(apiKeys).values({
		id,
		userId: user.id,
		name: parsed.data.name,
		prefix,
		keyHash: hash,
		scopes: scopesToJson([...new Set(parsed.data.scopes)]),
		mailboxScopeEnabled: true,
	});
	if (mailboxIds.length)
		await db.insert(mcpKeyMailboxes).values(mailboxIds.map((mailboxId) => ({ keyId: id, mailboxId })));

	return NextResponse.json({ id, name: parsed.data.name, prefix, key: fullKey, mailboxIds });
}

export async function DELETE(request: Request) {
	const env = getEnv();
	const { user, error } = await requireSessionUser(env, request);
	if (error) return error;
	if (!hasValidSessionMutationOrigin(request)) return NextResponse.json({ error: "Invalid origin" }, { status: 403 });
	const id = new URL(request.url).searchParams.get("id");
	if (!id) return NextResponse.json({ error: "Key required" }, { status: 400 });
	const db = getDb(env);
	const [key] = await db
		.select({ id: apiKeys.id, scopes: apiKeys.scopes })
		.from(apiKeys)
		.where(and(eq(apiKeys.id, id), eq(apiKeys.userId, user.id), notInArray(apiKeys.kind, ["oauth", "calendar_feed"])))
		.limit(1);
	if (!key) return NextResponse.json({ error: "Key not found" }, { status: 404 });
	if (parseScopes(key.scopes).some((scope) => ["domains", "accounts", "mailboxes"].includes(scope)))
		return NextResponse.json({ error: "Manage this key in Admin API keys" }, { status: 403 });
	await db
		.update(agentSendApprovals)
		.set({ status: "cancelled" })
		.where(and(eq(agentSendApprovals.requestKeyId, id), eq(agentSendApprovals.status, "pending")));
	await db.delete(apiKeys).where(and(eq(apiKeys.id, id), eq(apiKeys.userId, user.id)));
	return NextResponse.json({ ok: true });
}
