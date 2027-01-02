import { NextResponse } from "next/server";
import { getCurrentUser } from "@/lib/auth/cookies";
import { getEnv } from "@/lib/cloudflare";
import { getMessageThreadForUser } from "@/lib/email/thread-view";
import { ANSWER_USER_HEADER } from "@/lib/start/start-request-utils";

type MessageRouteParams = {
	params: Promise<{ messageId: string }>;
};

/**
 * Every message in the same conversation as `messageId`, oldest first, with bodies. With `?detail=1` it adds
 * `opened`, the rest of what the reader shows of the opened message, so opening one takes this request alone.
 */
export async function GET(request: Request, { params }: MessageRouteParams) {
	const env = getEnv();
	const user = await getCurrentUser(env, request);
	if (!user) {
		return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
	}

	const { messageId } = await params;
	const detail = new URL(request.url).searchParams.get("detail") === "1";
	const data = await getMessageThreadForUser(env, user, messageId, { detail });
	if (!data) {
		return NextResponse.json({ error: "Not found" }, { status: 404 });
	}

	// Named for the browser's local copy: an answer is only ever kept for the user it was given to.
	return NextResponse.json(data, { headers: { [ANSWER_USER_HEADER]: user.id } });
}
