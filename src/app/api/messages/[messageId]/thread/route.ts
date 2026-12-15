import { NextResponse } from "next/server";
import { getCurrentUser } from "@/lib/auth/cookies";
import { getEnv } from "@/lib/cloudflare";
import { getMessageThreadForUser } from "@/lib/email/thread-view";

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

	return NextResponse.json(data);
}
