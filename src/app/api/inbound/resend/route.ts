import { NextResponse } from "next/server";
import { getEnv } from "@/lib/cloudflare";
import { receiveProviderNotice } from "@/lib/email/provider-notices";
import { RequestBodyTooLargeError } from "@/lib/http/errors";
import { readTextBody } from "@/lib/http/request";

export const dynamic = "force-dynamic";

/** The event names the message; its content is fetched separately, so the body is small. */
const MAX_EVENT_BYTES = 256 * 1024;

/** Resend's `email.received` webhook (`handleResendNotice`). */
export async function POST(request: Request) {
	const env = getEnv();
	const signature = {
		id: request.headers.get("svix-id"),
		timestamp: request.headers.get("svix-timestamp"),
		signature: request.headers.get("svix-signature"),
	};
	let body: string;
	try {
		// Capped while reading, before the signature is checked: a chunked body declares no length.
		body = await readTextBody(request, MAX_EVENT_BYTES);
	} catch (error) {
		if (error instanceof RequestBodyTooLargeError)
			return NextResponse.json({ error: "Body too large" }, { status: 413 });
		throw error;
	}
	if (!signature.id || !signature.timestamp || !signature.signature)
		return NextResponse.json({ error: "Invalid signature" }, { status: 401 });
	const notice = {
		kind: "inbound.provider_notice",
		provider: "resend",
		signature,
		body,
		cameInAt: Date.now(),
	} as const;
	const answer = await receiveProviderNotice(env, notice);
	return NextResponse.json(answer.body, { status: answer.status });
}
