import { getEmailAddress } from "@/lib/email/address";
import { SenderRefusedError } from "@/lib/email/sender-errors";

export const SWITCHED_ON_ACTION = "domain.switched_on";
export const SWITCHED_OFF_ACTION = "domain.switched_off";
/** The audit rows of the switch, which Admin → Activity shows. */
export const DOMAIN_SWITCH_ACTIONS = [SWITCHED_ON_ACTION, SWITCHED_OFF_ACTION];

/** What a sender of mail to a domain that is switched off is told. */
export const SWITCHED_OFF_REJECT_REASON = "This domain does not accept mail";

/**
 * Mail accepted this shortly after the switch still counts as accepted before it: the message was let in just before,
 * its time of arrival is noted a moment later, and the switch is stored in whole seconds.
 */
const ACCEPTED_GRACE_MS = 60_000;

const SWITCHED_OFF_TEXT = " is switched off. An administrator can switch it on again on the Domains page.";

/** Sending from a domain that is switched off. */
export class DomainSwitchedOffError extends SenderRefusedError {
	constructor(readonly hostname: string) {
		super(`${hostname}${SWITCHED_OFF_TEXT}`);
		this.name = "DomainSwitchedOffError";
	}
}

/** Whether a failed send's message is that of `DomainSwitchedOffError`. */
export function isSwitchedOffMessage(message: string): boolean {
	return message.endsWith(SWITCHED_OFF_TEXT);
}

/** The domain of an address, with or without a display name. */
export function hostnameOf(address: string): string {
	const plain = getEmailAddress(address);
	return plain.slice(plain.lastIndexOf("@") + 1).toLowerCase();
}

/** Splits addresses by whether their domain is switched on. Subdomains are domains of their own. */
export function splitBySwitch(
	addresses: readonly string[],
	switchedOff: ReadonlySet<string>,
): { on: string[]; off: string[] } {
	const on: string[] = [];
	const off: string[] = [];
	for (const address of addresses) (switchedOff.has(hostnameOf(address)) ? off : on).push(address);
	return { on, off };
}

/** Mail Kite had already taken in when the domain was switched off is still delivered: its sender was told so. */
export function wasTakenInBefore(disabledAt: Date, acceptedAt: number | undefined): boolean {
	return acceptedAt !== undefined && acceptedAt < disabledAt.getTime() + ACCEPTED_GRACE_MS;
}

/**
 * When a message on the inbound queue came in (epoch ms): since it is held or waits, or the time in its raw key. 0 when
 * nothing says so (mail of a provider, whose key is made from its message id): it was let in, or it would not be there.
 */
export function takenInAt(payload: { rawR2Key: string; heldSince?: number; waitingSince?: number }): number {
	const fromKey = /^inbound\/(\d{13})-/.exec(payload.rawR2Key)?.[1];
	const times = [payload.heldSince, payload.waitingSince, fromKey === undefined ? undefined : Number(fromKey)];
	const known = times.filter((time) => time !== undefined);
	return known.length ? Math.min(...known) : 0;
}
