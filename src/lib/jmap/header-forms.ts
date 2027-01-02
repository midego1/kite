import { decodeEncodedWords } from "@/lib/email/mailing-list-utils";
import { addresses } from "./draft-fields";
import type { JmapSetError } from "./types";

/** What a header field holds, which decides the forms (RFC 8621 §4.1.2) Kite can read it in. */
type Kind = "ids" | "text" | "addresses";

/** The header fields Kite keeps, and the property of an email each one is. */
const FIELDS = new Map<string, { property: string; kind: Kind }>([
	["message-id", { property: "messageId", kind: "ids" }],
	["in-reply-to", { property: "inReplyTo", kind: "ids" }],
	["references", { property: "references", kind: "ids" }],
	["subject", { property: "subject", kind: "text" }],
	["from", { property: "from", kind: "addresses" }],
	["to", { property: "to", kind: "addresses" }],
	["cc", { property: "cc", kind: "addresses" }],
	["bcc", { property: "bcc", kind: "addresses" }],
	["reply-to", { property: "replyTo", kind: "addresses" }],
]);
const KINDS = new Map([...FIELDS.values()].map(({ property, kind }) => [property, kind]));

type HeaderForms = {
	/** The create, with every field a `header:` form gives as its own property. */
	value: Record<string, unknown>;
	/** A refusal that names what the client sent: the `header:` form, where a property was read from one. */
	refusal(error: JmapSetError): { error: JmapSetError };
};

const invalid = (properties: string[], description: string): { error: JmapSetError } => ({
	error: { type: "invalidProperties", properties, description },
});

/** A header field on one line, without the space around it (RFC 5322 §2.2.3). */
const unfold = (text: string) => text.replace(/\r?\n(?=[ \t])/g, "").trim();

/** The value of a form as its property holds it, or undefined for a form Kite cannot read without losing something. */
function propertyValue(kind: Kind, form: string, value: unknown): unknown {
	const raw = form === "" || form === "asraw";
	if (kind === "addresses") return form === "asaddresses" ? value : undefined;
	if (kind === "ids" && form === "asmessageids") return value;
	if (!raw && form !== "astext") return undefined;
	if (kind === "ids") return typeof value === "string" ? [...value.matchAll(/<([^<>\s]+)>/g)].map(([, id]) => id) : [];
	if (typeof value !== "string") return value;
	const text = unfold(value);
	return raw ? (decodeEncodedWords(text) ?? text) : text;
}

/** What a property's value says, to compare two that give the same field; empty when it says nothing. */
function meaning(kind: Kind, value: unknown): string {
	let parts: unknown[] | null = null;
	if (kind === "text") parts = typeof value === "string" ? [unfold(value)].filter(Boolean) : null;
	else if (kind === "addresses") parts = addresses(value)?.map(({ name, email }) => [name, email.trim()]) ?? null;
	else if (Array.isArray(value))
		parts = value.filter((id) => typeof id === "string" && id).map((id: string) => id.trim().replace(/^<(.*)>$/, "$1"));
	return parts?.length === 0 ? "" : JSON.stringify(parts ?? value);
}

const isBlank = (value: unknown) =>
	typeof value === "string" ? !value.trim() : Array.isArray(value) && value.length === 0;

/**
 * An `Email/set` create with the `header:` forms of the fields Kite keeps read as their properties, as RFC 8621 §4.6
 * lets a client send either; everything after this reads properties only. A form is refused only when reading it would
 * lose something: addresses in another form than `asAddresses`, `:all`, and one field given twice with different
 * values. Null and an empty value give nothing, whatever stands beside them. A form of Message-ID Kite cannot read is
 * left out, as for every other header field: the message gets an id of its own.
 */
export function readHeaderForms(create: Record<string, unknown>): HeaderForms | { error: JmapSetError } {
	const sources = new Map<string, { key: string; value: unknown; says: string }>();
	const unreadable: string[] = [];
	for (const [key, given] of Object.entries(create)) {
		if (given === undefined || given === null) continue;
		const [prefix, name = "", ...rest] = key.split(":");
		const field = prefix === "header" ? FIELDS.get(name.trim().toLowerCase()) : undefined;
		const property = field?.property ?? key;
		const kind = field?.kind ?? KINDS.get(key);
		if (!kind) continue;
		const form = rest.join(":").toLowerCase();
		const value = field ? propertyValue(kind, form, given) : given;
		if (value === undefined) {
			if (property !== "messageId" && (form.endsWith("all") || !isBlank(given))) unreadable.push(key);
			continue;
		}
		const says = meaning(kind, value);
		const earlier = sources.get(property);
		if (!says) continue;
		if (!earlier) sources.set(property, { key, value, says });
		else if (earlier.says !== says)
			return invalid([earlier.key, key], "The same header field is given twice, with different values");
	}
	if (unreadable.length)
		return invalid(unreadable, "Give this field as its own property, or addresses as header:…:asAddresses");
	const read = [...sources].map(([property, { value }]) => [property, value] as const);
	return {
		value: { ...create, ...Object.fromEntries(read) },
		refusal: (error) => ({
			error: error.properties
				? { ...error, properties: error.properties.map((property) => sources.get(property)?.key ?? property) }
				: error,
		}),
	};
}
