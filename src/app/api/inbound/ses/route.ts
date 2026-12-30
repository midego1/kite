import { NextResponse } from "next/server";
import { getEnv } from "@/lib/cloudflare";
import { clientAddress, receiveProviderNotice } from "@/lib/email/provider-notices";
import { isForeignSesToken } from "@/lib/email/notice-door";
import { RequestBodyTooLargeError } from "@/lib/http/errors";
import { readTextBody } from "@/lib/http/request";

/** SNS messages are at most 256 KB; the envelope around one adds its signature and a few fields. */
const MAX_ENVELOPE_BYTES = 512 * 1024;

export const dynamic = "force-dynamic";

/** Amazon SNS endpoint for SES inbound mail (`handleSesNotice`). SNS posts JSON as text/plain. */
export async function POST(request: Request) {
	const env = getEnv();
	const token = new URL(request.url).searchParams.get("token") ?? "";
	if (await isForeignSesToken(env, token)) return NextResponse.json({ error: "Forbidden" }, { status: 403 });
	let body: string;
	try {
		// Capped while reading: a chunked body declares no length.
		body = await readTextBody(request, MAX_ENVELOPE_BYTES);
	} catch (error) {
		if (error instanceof RequestBodyTooLargeError)
			return NextResponse.json({ error: "Body too large" }, { status: 413 });
		throw error;
	}
	const notice = { kind: "inbound.provider_notice", provider: "ses", token, body, cameInAt: Date.now() } as const;
	const answer = await receiveProviderNotice(env, notice, clientAddress(request));
	return NextResponse.json(answer.body, { status: answer.status });
}
