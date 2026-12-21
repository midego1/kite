import { NextResponse } from "next/server";
import { requireSessionUser } from "@/lib/api/auth";
import { getEnv } from "@/lib/cloudflare";
import {
	START_MAILBOXES_URL,
	START_SESSION_URL,
	autoMailboxId,
	parseStartParts,
	wantsAutoMailbox,
	withMailboxId,
	type StartPart,
} from "@/lib/start/start-request-utils";
import { GET as getSession } from "../auth/me/route";
import { GET as getMailboxes } from "../mailboxes/route";
import { GET as getMessages } from "../messages/route";
import { GET as getCounts } from "../messages/counts/route";

type PartHandler = (request: Request) => Promise<Response>;

function handlerOf(url: string): PartHandler {
	if (url === START_SESSION_URL) return getSession;
	if (url === START_MAILBOXES_URL) return getMailboxes;
	return url.startsWith("/api/messages/counts") ? getCounts : getMessages;
}

/**
 * One part: its own route handler, called with the browser's request headers at the part's address, so the part
 * is authorised and answered exactly as when the browser asks for that address itself. A part that fails is left
 * out, and the browser then asks for it the usual way.
 */
async function answerPart(request: Request, url: string): Promise<StartPart | null> {
	try {
		const response = await handlerOf(url)(new Request(new URL(url, request.url), { headers: request.headers }));
		return { url, status: response.status, body: (await response.json()) as unknown };
	} catch {
		return null;
	}
}

/**
 * The start-up request (src/lib/start/start-request-utils.ts): the session and the mailboxes, plus the list and
 * counts a mail view named, in one answer. Read-only, and nothing here decides access: each part does.
 */
export async function GET(request: Request) {
	const { error } = await requireSessionUser(getEnv(), request);
	if (error) return error;
	const asked = parseStartParts(new URL(request.url).searchParams);
	if (!asked) return NextResponse.json({ error: "Unknown start-up part" }, { status: 400 });

	const session = answerPart(request, START_SESSION_URL);
	const mailboxes = answerPart(request, START_MAILBOXES_URL);
	// A part that leaves its mailbox to the server waits for the mailbox list; the others run beside it.
	const parts = asked.map(async (url) => {
		if (!wantsAutoMailbox(url)) return answerPart(request, url);
		const list = await mailboxes;
		const mailboxId = list?.status === 200 ? autoMailboxId(list.body) : null;
		return mailboxId ? answerPart(request, withMailboxId(url, mailboxId)) : null;
	});
	const answered = await Promise.all([session, mailboxes, ...parts]);
	return NextResponse.json(
		{ parts: answered.filter((part): part is StartPart => part !== null) },
		{ headers: { "Cache-Control": "private, no-store" } },
	);
}
