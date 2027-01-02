import { AwsError } from "@/lib/aws/client";
import { SubmissionError } from "@/lib/external-accounts/submit";

/*
 * Whether a send that failed can have gone out all the same. Whoever wrote the message is told that it was not sent only
 * when that is certain, and otherwise to look in Sent first (`postSend` in the composer): sending it again could deliver
 * it twice.
 */
const mayHaveGoneOut = new WeakSet<Error>();

/** The two answers of Cloudflare Email Sending after which some recipient may have the message. */
const OPEN_CODES = new Set(["E_DELIVERY_FAILED", "E_INTERNAL_SERVER_ERROR"]);
/** Of a request the provider may still be working on. */
const OPEN_STATUSES = new Set([408, 409]);

/** The provider answered that it did not take the message. No answer, or an error on its side, says nothing. */
function isRefusal(error: Error): boolean {
	if (error instanceof SubmissionError) return !error.deliveryUnknown;
	const { status, code, responseCode } = error as { status?: unknown; code?: unknown; responseCode?: unknown };
	// An SMTP server's reply (nodemailer): no error without one, such as a lost connection, has it.
	if (typeof responseCode === "number") return responseCode >= 400;
	if (error instanceof AwsError || typeof status === "number")
		return Number(status) >= 400 && Number(status) < 500 && !OPEN_STATUSES.has(Number(status));
	return typeof code === "string" && code.startsWith("E_") && !OPEN_CODES.has(code);
}

/** Notes the error of a send that had been handed to its provider. */
export function noteFailedDelivery(error: unknown) {
	if (error instanceof Error && !isRefusal(error)) mayHaveGoneOut.add(error);
}

/** For an error of `sendEmail`: the message has reached nobody and will not. */
export function surelyNotSent(error: unknown): boolean {
	return error instanceof Error && !mayHaveGoneOut.has(error);
}
