import { NextResponse } from "next/server";
import { and, eq, or } from "drizzle-orm";
import { getEnv } from "@/lib/cloudflare";
import { getDb } from "@/db";
import { mailboxes, users } from "@/db/schema";
import { authenticateAdminApiKey } from "@/lib/api/admin-auth";
import { updateMailboxSchema } from "@/lib/validators";
import { getMailboxUpdateValues } from "@/app/api/mailboxes/[id]/utils";
import { MailboxRoutingError, removeMailboxDomainRouting } from "@/lib/mailboxes/domain-addresses";
import { saveMailboxSettings } from "@/lib/mailboxes/provision-routing";
import type { AdminMailboxRouteParams } from "./types";
import { deleteMailboxWithContents } from "@/lib/mailboxes/delete";

async function managedMailbox(request: Request, id: string) {
	const env = getEnv();
	const auth = await authenticateAdminApiKey(env, request, "mailboxes");
	if (!auth) return { env, mailbox: null, error: NextResponse.json({ error: "Unauthorized" }, { status: 401 }) };
	const [mailbox] = await getDb(env)
		.select({
			id: mailboxes.id,
			userId: mailboxes.userId,
			domainId: mailboxes.domainId,
			localPart: mailboxes.localPart,
			displayName: mailboxes.displayName,
			type: mailboxes.type,
			disabled: mailboxes.disabled,
			useAllDomains: mailboxes.useAllDomains,
			createdAt: mailboxes.createdAt,
		})
		.from(mailboxes)
		.innerJoin(users, eq(mailboxes.userId, users.id))
		.where(and(eq(mailboxes.id, id), or(eq(users.id, auth.userId), eq(users.createdByUserId, auth.userId))))
		.limit(1);
	if (!mailbox)
		return { env, mailbox: null, error: NextResponse.json({ error: "Mailbox not found" }, { status: 404 }) };
	return { env, mailbox, error: null };
}

export async function GET(request: Request, { params }: AdminMailboxRouteParams) {
	const access = await managedMailbox(request, (await params).id);
	if (access.error) return access.error;
	return NextResponse.json({ mailbox: access.mailbox });
}

export async function PATCH(request: Request, { params }: AdminMailboxRouteParams) {
	const access = await managedMailbox(request, (await params).id);
	if (access.error) return access.error;
	const parsed = updateMailboxSchema.safeParse(await request.json().catch(() => null));
	if (!parsed.success) return NextResponse.json({ error: parsed.error.flatten() }, { status: 400 });
	const db = getDb(access.env);
	let keptAddresses: string[];
	try {
		keptAddresses = await saveMailboxSettings(access.env, db, access.mailbox!, getMailboxUpdateValues(parsed.data));
	} catch (error) {
		if (!(error instanceof MailboxRoutingError)) throw error;
		return NextResponse.json({ error: error.message }, { status: 502 });
	}
	return NextResponse.json({ ok: true, ...(keptAddresses.length > 0 ? { keptAddresses } : {}) });
}

export async function DELETE(request: Request, { params }: AdminMailboxRouteParams) {
	const access = await managedMailbox(request, (await params).id);
	if (access.error) return access.error;
	const db = getDb(access.env);
	try {
		await removeMailboxDomainRouting(access.env, db, access.mailbox!);
	} catch (error) {
		return NextResponse.json(
			{ error: error instanceof Error ? error.message : "Failed to remove Cloudflare routing rule" },
			{ status: 502 },
		);
	}
	const result = await deleteMailboxWithContents(access.env, access.mailbox!.id);
	return NextResponse.json({ ok: true, ...result });
}
