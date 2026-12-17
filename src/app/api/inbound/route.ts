import { NextResponse } from "next/server";
import { getEnv } from "@/lib/cloudflare";
import { intakeIncomingMail } from "@/lib/email/intake";
import { readRelayHeader, verifyInboundSignature } from "@/lib/email/intake-signature";
import { inboundAttachmentLimitReasonFromRaw } from "@/lib/email/inbound-attachments";
import { readRelayHeaders } from "@/lib/email/relay-headers";
import { recordRelaySignatureProblem } from "@/lib/alerts/relay-signature";
import { isExampleSecret } from "@/lib/security/example-secrets";
import { RequestBodyTooLargeError } from "@/lib/http/errors";
import { readRawBody } from "@/lib/http/request";

export const dynamic = "force-dynamic";

const MAX_MESSAGE_BYTES = 25 * 1024 * 1024;

/**
 * Inbound mail from the Cloudflare email relay Worker (deploy/cloudflare-email-relay).
 * The body is the raw RFC 5322 message; envelope addresses travel in headers and
 * the request is HMAC-signed with INBOUND_WEBHOOK_SECRET. The response tells the
 * relay whether to reject or forward, since only it can act on the live message.
 */
export async function POST(request: Request) {
	const env = getEnv();
	const secret = env.INBOUND_WEBHOOK_SECRET?.trim();
	if (!secret) return NextResponse.json({ error: "INBOUND_WEBHOOK_SECRET is not configured" }, { status: 503 });
	// A published example value would let anyone who read the repository post signed mail.
	if (isExampleSecret(secret))
		return NextResponse.json({ error: "INBOUND_WEBHOOK_SECRET is an example value" }, { status: 503 });

	const from = readRelayHeader(request.headers, "from") ?? "";
	const to = readRelayHeader(request.headers, "to") ?? "";
	const signature = readRelayHeader(request.headers, "signature") ?? "";
	// An unsigned request is refused before its body is read; a signed one is read with a hard cap.
	if (!from || !to || !signature) return NextResponse.json({ error: "Invalid signature" }, { status: 401 });
	let raw: ArrayBuffer;
	try {
		raw = await readRawBody(request, MAX_MESSAGE_BYTES);
	} catch (error) {
		if (error instanceof RequestBodyTooLargeError)
			return NextResponse.json({ error: "Message exceeds the 25 MiB receiving limit" }, { status: 413 });
		throw error;
	}
	if (!(await verifyInboundSignature(secret, signature, raw, from, to))) {
		return NextResponse.json({ error: "Invalid signature" }, { status: 401 });
	}
	const attachmentLimitReason = await inboundAttachmentLimitReasonFromRaw(raw);
	if (attachmentLimitReason) return NextResponse.json({ action: "reject", reason: attachmentLimitReason });

	const {
		headers,
		authenticationResults,
		signature: headersSignature,
	} = await readRelayHeaders(secret, request.headers, raw, from, to);
	if (headersSignature !== "valid")
		await recordRelaySignatureProblem(env, headersSignature).catch((error) =>
			console.error("Recording the relay headers signature problem failed", error),
		);

	let forwardTo: string | null = null;
	let forwardHeaders: Record<string, string> = {};
	const result = await intakeIncomingMail(
		env,
		{ from, to, raw, headers, authenticationResults },
		{
			// The relay performs the forward on the live message; report it as done so keep-copy applies.
			forward: async (destination, extra) => {
				forwardTo = destination;
				forwardHeaders = extra;
				return true;
			},
		},
	);
	return NextResponse.json({ ...result, forwardTo, forwardHeaders });
}
