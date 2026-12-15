/**
 * Plus-addressing (upstream Mailflare #416): mail to `name+tag@domain` is delivered to the mailbox `name@domain`,
 * because routing folds the tag (`normalizeRecipientLocalPart`, `recipient-address.ts`). The tag would then be lost
 * whenever the message's own To and Cc fields do not name the tagged address (a Bcc, a mailing list), so intake
 * records the envelope recipient in a `Delivered-To` trace field (RFC 9228) at the top of the stored message, which
 * **Show original** and every export keep. Only tagged recipients get one: a plain address is already the mailbox.
 */

/** Whether `address` carries a `+tag` in its local part. */
function isTaggedAddress(address: string): boolean {
	const at = address.lastIndexOf("@");
	return at > 0 && address.slice(0, at).includes("+");
}

/** Printable ASCII without spaces or angle brackets: what an envelope address may hold in a header field. */
const SAFE_ADDRESS = /^[\x21-\x3b\x3d\x3f-\x7e]+$/;

/** The line ending the message's header block uses, so the added field matches it. */
function lineEnding(bytes: Uint8Array): string {
	const newline = bytes.indexOf(0x0a);
	return newline > 0 && bytes[newline - 1] === 0x0d ? "\r\n" : newline === -1 ? "\r\n" : "\n";
}

/**
 * The raw message to store for envelope recipient `recipient`: with a `Delivered-To` field in front when the
 * recipient is a tagged address, otherwise `raw` unchanged. A recipient that could break the header is left out.
 */
export function withDeliveredTo(raw: ArrayBuffer, recipient: string): ArrayBuffer {
	if (!isTaggedAddress(recipient) || !SAFE_ADDRESS.test(recipient)) return raw;
	const bytes = new Uint8Array(raw);
	const field = new TextEncoder().encode(`Delivered-To: ${recipient}${lineEnding(bytes)}`);
	const stored = new Uint8Array(field.byteLength + bytes.byteLength);
	stored.set(field);
	stored.set(bytes, field.byteLength);
	return stored.buffer;
}
