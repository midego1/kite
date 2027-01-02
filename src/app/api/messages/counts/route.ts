import { NextResponse } from "next/server";
import { getDb } from "@/db";
import { getCurrentUser } from "@/lib/auth/cookies";
import { getEnv } from "@/lib/cloudflare";
import { buildMessageCounts, parseCountsBreakdown } from "./utils";
import { listAccessibleMailboxIds } from "@/lib/mailboxes/access";
import { resolveMailboxScope } from "@/lib/mailboxes/scope-utils";
import { loadMessageCountRows } from "@/lib/messages/count-rows";
import { ANSWER_USER_HEADER } from "@/lib/start/start-request-utils";

export async function GET(request: Request) {
	const env = getEnv();
	const user = await getCurrentUser(env, request);
	if (!user) {
		return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
	}

	const url = new URL(request.url);
	const db = getDb(env);
	// One mailbox, the All mailboxes view's filter, or every mailbox the user can open; the
	// counts of several mailboxes add up, row by row, in buildMessageCounts.
	const scope = resolveMailboxScope(
		{ mailboxId: url.searchParams.get("mailboxId"), mailboxIds: url.searchParams.get("mailboxIds") },
		await listAccessibleMailboxIds(db, user),
	);
	if (!scope.ok) {
		return NextResponse.json({ error: "Mailbox not found" }, { status: 404 });
	}

	const rows = await loadMessageCountRows(db, scope.ids, user.id);

	const breakdown = parseCountsBreakdown(url.searchParams.get("breakdown"));
	return NextResponse.json(
		{ counts: buildMessageCounts(rows, breakdown) },
		{ headers: { [ANSWER_USER_HEADER]: user.id } },
	);
}
