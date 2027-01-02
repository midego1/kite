import { NextResponse } from "next/server";
import { surelyNotSent } from "@/lib/email/send-outcome";
import { SuppressedRecipientError, suppressedRecipientBody } from "@/lib/email/suppression-utils";
import { getSendErrorStatus } from "./error-utils";

/*
 * What `/api/send` answers when it does not work. `notSent` says that the message has certainly not gone out; after a
 * 5xx without it the composer says that it does not know (`postSend`).
 */

/** An answer from before anything was sent. */
export async function certainlyNotSent(refusal: Response) {
	const body = (await refusal.json()) as Record<string, unknown>;
	const { status, headers } = refusal;
	return NextResponse.json({ ...body, notSent: true }, { status, headers });
}

/** `accepted`: the send itself had worked, and something after it did not. */
export function sendFailure(error: unknown, accepted: boolean) {
	// An address on the sender's bounce and complaint list: the composer asks and sends again with it confirmed.
	if (error instanceof SuppressedRecipientError)
		return NextResponse.json(suppressedRecipientBody(error), { status: 409 });
	const message = error instanceof Error ? error.message : "Send failed";
	const notSent = !accepted && surelyNotSent(error);
	return NextResponse.json({ error: message, notSent }, { status: getSendErrorStatus(message) });
}
