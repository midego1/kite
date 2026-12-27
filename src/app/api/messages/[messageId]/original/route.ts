import { eq } from "drizzle-orm";
import { getDb } from "@/db";
import { messages } from "@/db/schema";
import { getCurrentUser } from "@/lib/auth/cookies";
import { getEnv } from "@/lib/cloudflare";
import { getMailboxAccessLevel } from "@/lib/mailboxes/access";
import { isHiddenDraft } from "@/lib/messages/draft-privacy-utils";
import { answeringOutOfReach, foundOrGone } from "@/lib/storage/out-of-reach";
import type { MessageOriginalRouteParams } from "./types";

export async function GET(request: Request, { params }: MessageOriginalRouteParams) {
	const env = getEnv();
	const user = await getCurrentUser(env, request);
	if (!user) return new Response("Unauthorized", { status: 401 });

	const { messageId } = await params;
	const db = getDb(env);
	const [message] = await db
		.select({
			mailboxId: messages.mailboxId,
			rawR2Key: messages.rawR2Key,
			status: messages.status,
			userId: messages.userId,
		})
		.from(messages)
		.where(eq(messages.id, messageId))
		.limit(1);
	if (!message?.mailboxId || isHiddenDraft(message, user.id)) return new Response("Message not found", { status: 404 });
	const access = await getMailboxAccessLevel(db, user, message.mailboxId);
	if (!access?.canRead) return new Response("Message not found", { status: 404 });
	if (!message.rawR2Key) {
		return new Response("Original source was not retained for this message.", { status: 404 });
	}

	const rawKey = message.rawR2Key;
	return answeringOutOfReach(async () => {
		const object = await foundOrGone(env, rawKey, () => env.BUCKET.get(rawKey));
		if (!object) return new Response("Original source is unavailable.", { status: 404 });
		return new Response(object.body, {
			headers: {
				"Content-Type": "text/plain; charset=utf-8",
				"Cache-Control": "private, no-store",
				"X-Content-Type-Options": "nosniff",
			},
		});
	}, "text");
}
