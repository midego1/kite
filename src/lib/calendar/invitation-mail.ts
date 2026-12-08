import { buildCallContext } from "@/lib/modules/capability-utils";
import { moduleHost } from "@/lib/modules/host";
import { normalizeTimeZone } from "@/lib/time/utils";

type Sender = { id: string; role: string; isPrimaryAdmin: boolean; timeZone?: string | null };

function senderContext(user: Sender) {
	return buildCallContext({
		trigger: "api",
		viewer: { userId: user.id, role: user.role, isPrimaryAdmin: user.isPrimaryAdmin },
		timeZone: normalizeTimeZone(user.timeZone),
	});
}

/**
 * The guests on the user's bounce and complaint list, when invitations go out from `mailboxId` (none without it),
 * asked before the event is saved: the send path refuses mail
 * to them, and a refusal after the save would leave the event behind with only some invitations sent.
 */
export async function listedAttendees(
	user: Sender,
	attendees: readonly string[],
	mailboxId: string | null | undefined,
): Promise<string[]> {
	return mailboxId && attendees.length ? moduleHost.mail.listedRecipients(senderContext(user), attendees) : [];
}

/** The 409 answer for `listedAttendees`, with the same code and fields as a refused send. */
export function listedAttendeesBody(addresses: readonly string[]) {
	const one = addresses.length === 1;
	return {
		error: `${addresses.join(", ")} ${one ? "has" : "have"} bounced or reported your mail as spam before. Remove ${one ? "this guest" : "these guests"}, or take ${one ? "the address" : "the addresses"} off Settings → Bounced addresses, to send the invitation.`,
		code: "SUPPRESSED_RECIPIENT",
		addresses,
	};
}

/** Sends one invitation or update mail per attendee through the module send path, as the acting user. */
export async function sendInvitationMail(
	user: Sender,
	input: {
		mailboxId: string;
		from?: string;
		attendees: string[];
		kind: "invitation" | "update";
		event: { title: string; description?: string | null };
		file: ArrayBuffer;
	},
): Promise<void> {
	const ctx = senderContext(user);
	const { title, description } = input.event;
	const subject = input.kind === "update" ? `Updated invitation: ${title}` : `Invitation: ${title}`;
	const text =
		description ||
		(input.kind === "update" ? `This event has been updated: ${title}.` : `You are invited to ${title}.`);
	const content = new TextDecoder().decode(input.file);
	await Promise.all(
		input.attendees.map((to) =>
			moduleHost.mail.send(ctx, {
				mailboxId: input.mailboxId,
				from: input.from,
				to: [to],
				subject,
				text,
				calendar: { content },
			}),
		),
	);
}
