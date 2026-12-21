import { NextResponse } from "next/server";
import { requireSessionUser } from "@/lib/api/auth";
import { getEnv } from "@/lib/cloudflare";
import {
	START_MAILBOXES_URL,
	START_PART_BUDGET_MS,
	START_SESSION_URL,
	autoMailboxId,
	parseStartParts,
	wantsAutoMailbox,
	withMailboxId,
	withinBudget,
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
 *
 * The session is therefore looked up once here and once more by every part (four to eight lookups on the primary).
 * Handing the loaded user to the parts would mean changing the four handlers so they can be called without their own
 * check, which is exactly what keeps a part as strict as its address; the lookups are indexed reads by token.
 */
export async function GET(request: Request) {
	const { error } = await requireSessionUser(getEnv(), request);
	if (error) return error;
	const asked = parseStartParts(new URL(request.url).searchParams);
	if (!asked) return NextResponse.json({ error: "Unknown start-up part" }, { status: 400 });

	const session = answerPart(request, START_SESSION_URL);
	const mailboxes = withinBudget(answerPart(request, START_MAILBOXES_URL), START_PART_BUDGET_MS);
	// A part that leaves its mailbox to the server waits for the mailbox list; the others run beside it.
	const answer = async (url: string) => {
		if (!wantsAutoMailbox(url)) return answerPart(request, url);
		const list = await mailboxes;
		const mailboxId = list?.status === 200 ? autoMailboxId(list.body) : null;
		return mailboxId ? answerPart(request, withMailboxId(url, mailboxId)) : null;
	};
	// A slow part must not hold the session answer back: past its budget (the mailbox list's too, above) a part is
	// left out, and the browser asks for that address alone while everything else is already there.
	const parts = asked.map((url) => withinBudget(answer(url), START_PART_BUDGET_MS));
	const answered = await Promise.all([session, mailboxes, ...parts]);
	return NextResponse.json(
		{ parts: answered.filter((part): part is StartPart => part !== null) },
		{ headers: { "Cache-Control": "private, no-store" } },
	);
}
