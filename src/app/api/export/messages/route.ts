import { NextResponse } from "next/server";
import { getDb } from "@/db";
import { requireSessionUser } from "@/lib/api/auth";
import { getEnv } from "@/lib/cloudflare";
import { ExportUnavailableError, exportMailboxToMbox } from "@/lib/export/mbox";
import {
	TEXT_ONLY_COUNT_HEADER,
	unreadExportMessage,
	UNREADABLE_COUNT_HEADER,
} from "@/lib/export/export-message-utils";
import { getMailboxAccessLevel } from "@/lib/mailboxes/access";
import { OUT_OF_REACH_HEADERS } from "@/lib/storage/out-of-reach";

export async function GET(request: Request) {
	const env = getEnv();
	const { user, error } = await requireSessionUser(env, request);
	if (error) return error;
	const url = new URL(request.url);
	const mailboxId = url.searchParams.get("mailboxId");
	if (!mailboxId) return NextResponse.json({ error: "Mailbox is required" }, { status: 400 });

	const access = await getMailboxAccessLevel(getDb(env), user, mailboxId);
	if (!access?.canRead) {
		return NextResponse.json({ error: "Mailbox not found" }, { status: 404 });
	}

	let exported: Awaited<ReturnType<typeof exportMailboxToMbox>>;
	try {
		exported = await exportMailboxToMbox(env, mailboxId, user.id);
	} catch (failure) {
		if (!(failure instanceof ExportUnavailableError)) throw failure;
		return NextResponse.json(
			{ error: unreadExportMessage(failure.unread), code: "BODY_UNAVAILABLE", unread: failure.unread },
			{ status: 503, headers: OUT_OF_REACH_HEADERS },
		);
	}
	const address = `${access.mailbox.localPart}.mbox`;
	return new Response(exported.mbox, {
		headers: {
			"Content-Type": "application/mbox; charset=utf-8",
			"Content-Disposition": `attachment; filename="${address}"`,
			"Cache-Control": "no-store",
			...(exported.gone ? { [TEXT_ONLY_COUNT_HEADER]: String(exported.gone) } : {}),
			...(exported.unreadable ? { [UNREADABLE_COUNT_HEADER]: String(exported.unreadable) } : {}),
		},
	});
}
