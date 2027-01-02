import { NextResponse } from "next/server";
import { and, eq } from "drizzle-orm";
import { getEnv } from "@/lib/cloudflare";
import { getDb } from "@/db";
import { domains, mailboxAliases, mailboxes, users } from "@/db/schema";
import { switchedOffHostnames } from "@/lib/domains/switched-off";
import { splitBySwitch } from "@/lib/domains/switched-off-utils";
import { selectRow } from "@/lib/db/pending-columns";
import { requireSessionUser } from "@/lib/api/auth";
import { newId } from "@/lib/ids";
import { tracksAccountIdentity } from "@/lib/profile/identity-utils";
import { ANSWER_USER_HEADER } from "@/lib/start/start-request-utils";
import { mailboxSchema, PLUS_TAG_MESSAGE, refusedPlusTag } from "@/lib/validators";
import { getMailboxesDomainAddresses } from "@/lib/mailboxes/domain-addresses";
import { routeNewMailbox } from "@/lib/mailboxes/provision-routing";
import { isAddressDelivered, isAssistantAddressTaken } from "@/lib/email/routing";
import { listScreenerSettings, enableScreenerForNewMailbox } from "@/lib/screener/settings";
import { aiOffMailboxIds } from "@/lib/agent/mailbox-ai";
import { getAgentEnabled } from "@/lib/agent/provider";
import { listSendIdentities } from "@/lib/external-accounts/identities";
import { getSemanticInstallSettings } from "@/lib/semantic/install-settings";
import { ensurePersonalMailbox } from "./utils";
import type { AppDatabase } from "@/db";

/**
 * The error body for a local part that is already a mailbox, an alias, delivers to one once dots and `+tags` are
 * folded the way delivery does (a use-all-domains mailbox, or a plain collision this exact check alone would miss,
 * such as `o.wner` beside an existing `owner`), or the assistant address, or null.
 */
async function localPartCollision(db: AppDatabase, domainId: string, hostname: string, localPart: string) {
	const [existing] = await db
		.select({ id: mailboxes.id })
		.from(mailboxes)
		.where(and(eq(mailboxes.domainId, domainId), eq(mailboxes.localPart, localPart)))
		.limit(1);
	if (existing) return { error: "Mailbox already exists" };
	const [existingAlias] = await db
		.select({ id: mailboxAliases.id })
		.from(mailboxAliases)
		.where(and(eq(mailboxAliases.domainId, domainId), eq(mailboxAliases.localPart, localPart)))
		.limit(1);
	if (existingAlias) return { error: "An alias already uses this address" };
	if (await isAddressDelivered(db, domainId, `${localPart}@${hostname}`))
		return { error: "This address already delivers to a mailbox" };
	if (await isAssistantAddressTaken(db, domainId, localPart))
		return { error: "The assistant already uses this address", code: "ADDRESS_IN_USE" };
	return null;
}

export async function GET(request: Request) {
	const env = getEnv();
	const { user, error } = await requireSessionUser(env, request);
	if (error) return error;
	const db = getDb(env);
	const rows = await ensurePersonalMailbox(env, db, user);
	const mailboxIds = rows.map((mailbox) => mailbox.id);
	// Everything below depends only on the mailbox list, so it is read in one round.
	const [screener, aiOff, identities, semanticSettings, assistantEnabled, ownAddresses, switchedOff] =
		await Promise.all([
			listScreenerSettings(db, mailboxIds),
			// "No AI for this mailbox": the UI hides or explains its AI features there; the server refuses them either way.
			aiOffMailboxIds(db, mailboxIds),
			// The user's own connected addresses, offered as From after each mailbox's own (spec §7.3).
			listSendIdentities(env, user.id),
			// Whether the By meaning search chip has anything to do: the feature's install switch and the assistant kill
			// switch, not a transient provider failure (a search still attempts meaning and reports that per request).
			getSemanticInstallSettings(env),
			getAgentEnabled(env),
			getMailboxesDomainAddresses(db, rows),
			switchedOffHostnames(db),
		]);
	const addresses = (mailboxId: string) => {
		const { on, off } = splitBySwitch(ownAddresses.get(mailboxId) ?? [], switchedOff);
		return { senderAddresses: on, ...(off.length ? { switchedOffAddresses: off } : {}) };
	};
	return NextResponse.json(
		{
			mailboxes: rows.map((mailbox) => ({
				...mailbox,
				...(mailbox.userId === user.id && tracksAccountIdentity(mailbox, user.email)
					? { displayName: user.name, hasAvatar: !!user.avatarKey }
					: {}),
				...addresses(mailbox.id),
				externalIdentities: identities.get(mailbox.id) ?? [],
				screener: screener.get(mailbox.id) ?? null,
				aiDisabled: aiOff.has(mailbox.id),
			})),
			canCreateShared: user.role === "admin",
			semanticSearchAvailable: semanticSettings.enabled && assistantEnabled,
		},
		{ headers: { [ANSWER_USER_HEADER]: user.id } },
	);
}

export async function POST(request: Request) {
	const env = getEnv();
	const { user, error } = await requireSessionUser(env, request);
	if (error) return error;
	const parsed = mailboxSchema.safeParse(await request.json());
	if (!parsed.success) {
		const error = refusedPlusTag(parsed.error) ? PLUS_TAG_MESSAGE : parsed.error.flatten();
		return NextResponse.json({ error }, { status: 400 });
	}

	const db = getDb(env);
	const mailboxType = parsed.data.type ?? "personal";
	if (mailboxType === "shared") {
		if (user.role !== "admin") {
			return NextResponse.json({ error: "Only admins can create shared inboxes" }, { status: 403 });
		}
	}
	const ownerUserId = mailboxType === "shared" ? user.id : (parsed.data.ownerUserId ?? user.id);
	if (ownerUserId !== user.id) {
		if (user.role !== "admin") {
			return NextResponse.json({ error: "Forbidden" }, { status: 403 });
		}
		const [owner] = await db
			.select({ id: users.id })
			.from(users)
			.where(and(eq(users.id, ownerUserId), eq(users.createdByUserId, user.id)))
			.limit(1);
		if (!owner) return NextResponse.json({ error: "Account not found" }, { status: 404 });
	}
	const domain = await selectRow(db, domains, eq(domains.id, parsed.data.domainId));
	const canUseDomain =
		domain &&
		(domain.userId === user.id ||
			(user.canManageMailboxes && !!user.createdByUserId && domain.userId === user.createdByUserId));
	if (!canUseDomain) {
		return NextResponse.json({ error: "Domain not found" }, { status: 404 });
	}

	const localPart = parsed.data.localPart.toLowerCase();
	const collision = await localPartCollision(db, domain.id, domain.hostname, localPart);
	if (collision) return NextResponse.json(collision, { status: 409 });

	const id = newId("mbx");
	const useAllDomains = parsed.data.useAllDomains === true;
	await db.insert(mailboxes).values({
		id,
		userId: ownerUserId,
		domainId: parsed.data.domainId,
		localPart,
		displayName: parsed.data.displayName,
		type: mailboxType,
		useAllDomains,
	});
	try {
		await routeNewMailbox(env, db, { id, domainId: domain.id, localPart, useAllDomains });
	} catch (err) {
		const message = err instanceof Error ? err.message : "Failed to create Cloudflare routing rule";
		return NextResponse.json({ error: message }, { status: 502 });
	}
	await enableScreenerForNewMailbox(db, id);

	const address = `${localPart}@${domain.hostname}`;

	return NextResponse.json({
		id,
		address,
		type: mailboxType,
	});
}
