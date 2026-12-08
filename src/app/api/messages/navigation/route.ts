import { NextResponse } from "next/server";
import { and, eq, gt, inArray, isNull, lte, ne, or } from "drizzle-orm";
import type { SQL } from "drizzle-orm";
import { getDb } from "@/db";
import { messages } from "@/db/schema";
import { getCurrentUser } from "@/lib/auth/cookies";
import { getEnv } from "@/lib/cloudflare";
import { viaSearchAvailable } from "@/lib/external-accounts/via";
import { viaSearchQuery } from "@/lib/external-accounts/via-utils";
import { listAccessibleMailboxIds } from "@/lib/mailboxes/access";
import { resolveMailboxScope } from "@/lib/mailboxes/scope-utils";
import { SENT_FOLDER_STATUSES } from "@/lib/messages/send-state-utils";
import { buildSearchConditions } from "@/lib/search/conditions";
import type { MessageFolder } from "@/hooks/types";
import { SCREENING_STATUS } from "@/lib/screener/screener-utils";
import { loadNavigationNeighbours, loadNavigationPosition } from "@/lib/messages/navigation";
import { parseOpenedIds } from "@/lib/messages/navigation-utils";
import type { MessageNavigationPositionResponse, MessageNavigationResponse } from "./types";

const folders: MessageFolder[] = ["inbox", "starred", "snoozed", "sent", "archived", "spam", "trash", "screener"];

function folderConditions(folder: MessageFolder, folderId: string | null): SQL[] {
	const conditions: SQL[] = [];
	if (folder === "inbox") {
		conditions.push(eq(messages.direction, "inbound"));
		conditions.push(eq(messages.status, "received"));
		if (!folderId) {
			conditions.push(isNull(messages.folderId));
			conditions.push(or(isNull(messages.snoozedUntil), lte(messages.snoozedUntil, new Date()))!);
		}
	} else if (folder === "starred") {
		conditions.push(eq(messages.starred, true));
		conditions.push(ne(messages.status, SCREENING_STATUS));
	} else if (folder === "screener") {
		conditions.push(eq(messages.status, SCREENING_STATUS));
	} else if (folder === "snoozed") {
		conditions.push(eq(messages.status, "received"));
		conditions.push(isNull(messages.folderId));
		conditions.push(gt(messages.snoozedUntil, new Date()));
	} else if (folder === "sent") {
		conditions.push(eq(messages.direction, "outbound"));
		conditions.push(inArray(messages.status, [...SENT_FOLDER_STATUSES]));
	} else {
		conditions.push(eq(messages.status, folder));
	}
	if (folderId) conditions.push(eq(messages.folderId, folderId));
	return conditions;
}

export async function GET(request: Request) {
	const env = getEnv();
	const user = await getCurrentUser(env, request);
	if (!user) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

	const params = new URL(request.url).searchParams;
	const folder = params.get("folder") as MessageFolder | null;
	if (!folder || !folders.includes(folder)) {
		return NextResponse.json({ error: "Invalid folder" }, { status: 400 });
	}

	// Only the open message's neighbours are answered, never the whole folder.
	const messageId = params.get("messageId");
	if (!messageId) return NextResponse.json({ error: "Missing messageId" }, { status: 400 });

	const folderId = params.get("folderId");
	const grouped = params.get("group") === "thread";
	const db = getDb(env);
	const scope = resolveMailboxScope(
		{ mailboxId: params.get("mailboxId"), mailboxIds: params.get("mailboxIds") },
		await listAccessibleMailboxIds(db, user),
	);
	if (!scope.ok) return NextResponse.json({ error: "Mailbox not found" }, { status: 404 });
	const conditions: SQL[] = folderConditions(folder, folderId);
	// An open account view (`?via=`) narrows the list to that account's mail, so Newer and Older stay inside it too.
	const view = params.get("via")?.trim();
	if (view) {
		const search = viaSearchQuery({ address: view });
		conditions.push(
			...buildSearchConditions(search, "UTC", { connectedAccounts: await viaSearchAvailable(env, search) }),
		);
	}

	const navigation = {
		db,
		rows: and(...conditions)!,
		mailboxIds: scope.ids,
		userId: user.id,
		messageId,
		opened: parseOpenedIds(params.get("unread")),
		grouped,
	};
	// `count=1` asks where the open message stands ("3 of 20") instead of for its neighbours: it reads the whole
	// folder, so the glass reader asks for it on its own, after the message is on screen.
	// `current=unread` counts the open message among the unread ones without adding it to `unread`, whose ids stay the
	// ones the neighbours were asked with.
	if (params.get("count") === "1") {
		const countOpenUnread = params.get("current") === "unread";
		const place = await loadNavigationPosition({ ...navigation, countOpenUnread });
		return NextResponse.json(place satisfies MessageNavigationPositionResponse);
	}
	const neighbours = await loadNavigationNeighbours(navigation);
	return NextResponse.json(neighbours satisfies MessageNavigationResponse);
}
