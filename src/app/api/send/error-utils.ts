import { isSwitchedOffMessage } from "@/lib/domains/switched-off-utils";
import { SEND_LIMIT_ERROR_PREFIX } from "@/lib/email/send-limits-utils";

export function getSendErrorStatus(message: string): number {
	if (message === "Mailbox is required") return 400;
	if (message.startsWith(SEND_LIMIT_ERROR_PREFIX)) return 429;
	if (
		message.startsWith("Attachments exceed") ||
		message.startsWith("Subject exceeds") ||
		message.startsWith("Headers exceed") ||
		message.startsWith("Message exceeds Cloudflare") ||
		message.startsWith("A message can include at most") ||
		message.startsWith("The message is about") ||
		message.includes("exceeds the 25 MB attachment limit")
	)
		return 400;
	if (
		message === "Mailbox not found" ||
		message === "Sender account not found" ||
		message === "You do not have permission to send from this mailbox" ||
		message === "Sender address does not match the selected mailbox" ||
		isSwitchedOffMessage(message) ||
		message.startsWith("You cannot send from this address right now") ||
		message.startsWith("Sending as a connected account works only from")
	) {
		return 403;
	}
	return 500;
}
