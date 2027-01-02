import type { SwitchOffImpact } from "@/lib/domains/switch-types";

const people = (count: number) => (count === 1 ? "1 person has" : `${count} people have`);

/** The question before a domain is switched off: what stops, what stays, and what else depends on it. */
export function switchOffQuestion(hostname: string, impact: SwitchOffImpact): { title: string; description: string } {
	const dropped = impact.receivingProvider === "resend" || impact.receivingProvider === "ses";
	const parts = [
		`Nobody can send from ${hostname}, and new mail to it is refused. ${
			dropped
				? "The sender is not told, because the receiving service has already accepted the mail."
				: "The sender is told that it was not delivered."
		}`,
	];
	if (impact.onlySystemSender)
		parts.push(
			`Warning: ${hostname} is the only domain that sends Kite's own mail. While it is off, nobody gets a password reset link, sign-in notice or alert. Someone who forgets their password then needs an administrator to set a new one.`,
		);
	else if (impact.sendsSystemMail)
		parts.push(
			`Kite's own mail, such as password reset links, goes out from ${hostname} now. Another domain takes over while it is off.`,
		);
	if (impact.recoveryAddresses)
		parts.push(
			`${people(impact.recoveryAddresses)} a recovery address on ${hostname}. A password reset link sent there does not arrive while it is off.`,
		);
	if (impact.waitingMessages)
		parts.push(
			impact.waitingMessages === 1
				? "1 scheduled or waiting message from it fails if it is due while the domain is off, and is not sent later by itself."
				: `${impact.waitingMessages} scheduled or waiting messages from it fail if they are due while the domain is off, and are not sent later by themselves.`,
		);
	parts.push("Mailboxes, mail, settings and DNS records stay as they are. You can switch it on again at any time.");
	return { title: `Switch ${hostname} off?`, description: parts.join("\n\n") };
}

const LISTED = 5;

/** What to say when the domain is on again but some addresses have no rule in Cloudflare, or nobody could look. */
export function unroutedText(hostname: string, addresses: readonly string[]): string {
	const more = addresses.length - LISTED;
	const list = addresses.slice(0, LISTED).join(", ") + (more > 0 ? ` and ${more} more` : "");
	return `${hostname} is on, but Cloudflare did not confirm where the mail of these addresses goes, so they may get none yet: ${list}. Switch the domain off and on again to try once more.`;
}
