import type { ParsedSearchQuery, SearchToken } from "./types";
import { dateFromZonedFields, normalizeTimeZone } from "@/lib/time/utils";

/**
 * Gmail-style search grammar shared by the search box and the API:
 *
 *   from:maya to:"sam okoro" subject:invoice has:attachment is:unread
 *   is:starred after:2026-09-01 before:2026-09-30 via:gmail "exact phrase" -excluded word
 *
 * `via:` names a connected account (a provider, an address, a label or a domain; `viaSearchFilter`).
 * The older `title:` and bare `:unread` / `:read` forms keep working.
 */
const OPERATOR_RE = /(?:^|\s)(from|to|subject|title|has|is|after|before|newer|older|via):(?:"([^"]*)"|(\S+))/gi;

/** A value that is one whole email address (a dot in the domain), which `from:` then matches exactly; `maya@acme` stays a word match. */
function isEmailAddressValue(value: string): boolean {
	return /^[^\s@<>"]+@[^\s@<>".]+\.[^\s@<>"]+$/.test(value);
}

/** SQLite's lower() folds only A-Z, so the JS side must fold the same letters: `Ünal@x.de` has to equal itself. */
function asciiLower(value: string): string {
	return value.replace(/[A-Z]/g, (letter) => letter.toLowerCase());
}

/**
 * The two shapes a stored `from_addr` takes for one address, as lower-case SQL operands: the bare address, or a
 * header ending in `<address>` (`LIKE … ESCAPE '\'`, so `_` and `%` in an address are taken literally).
 */
export function exactSenderMatch(address: string): { equals: string; endsWith: string } {
	const equals = asciiLower(address.trim());
	return { equals, endsWith: `%<${equals.replace(/[\\%_]/g, (char) => `\\${char}`)}>` };
}

/** `has:attachment`, `is:unread`, `is:read` and `is:starred`; any other value is dropped. */
function applyFlagOperator(parsed: ParsedSearchQuery, key: string, value: string): void {
	if (key === "has") {
		if (/^attachments?$/i.test(value)) parsed.hasAttachment = true;
	} else if (/^unread$/i.test(value)) parsed.read = "unread";
	else if (/^read$/i.test(value)) parsed.read = "read";
	else if (/^starred$/i.test(value)) parsed.starred = true;
}

export function parseSearchQuery(raw: string, timeZone = "UTC"): ParsedSearchQuery {
	const parsed: ParsedSearchQuery = { text: "", needsFullText: false };
	let rest = raw ?? "";

	rest = rest.replace(OPERATOR_RE, (_match, key: string, quoted: string | undefined, bare: string | undefined) => {
		const value = (quoted ?? bare ?? "").trim();
		switch (key.toLowerCase()) {
			case "from":
				// One whole address is exact: "hi@cursor.com" must not find x.hi@cursor.com or hi@cursor.com.evil.test.
				if (isEmailAddressValue(value)) parsed.fromAddress = asciiLower(value);
				else parsed.from = value;
				break;
			case "to":
				parsed.to = value;
				break;
			case "subject":
			case "title":
				parsed.subject = value;
				break;
			case "has":
			case "is":
				applyFlagOperator(parsed, key.toLowerCase(), value);
				break;
			case "after":
			case "newer":
				parsed.after = parseDate(value, timeZone) ?? parsed.after;
				break;
			case "before":
			case "older":
				parsed.before = parseDate(value, timeZone) ?? parsed.before;
				break;
			case "via":
				if (value) parsed.via = value;
				break;
		}
		return " ";
	});

	if (/(^|\s):unread(?=\s|$)/i.test(rest)) {
		parsed.read = "unread";
		rest = rest.replace(/(^|\s):unread(?=\s|$)/gi, " ");
	} else if (/(^|\s):read(?=\s|$)/i.test(rest)) {
		parsed.read = "read";
		rest = rest.replace(/(^|\s):read(?=\s|$)/gi, " ");
	}

	parsed.text = rest.replace(/\s+/g, " ").trim();
	parsed.needsFullText = !!(parsed.text || parsed.from || parsed.fromAddress || parsed.to || parsed.subject);
	return parsed;
}

function parseDate(value: string, timeZone: string): Date | undefined {
	const match = value.match(/^(\d{4})[-/](\d{1,2})[-/](\d{1,2})$/);
	if (!match) return undefined;
	const date = new Date(0);
	date.setUTCFullYear(Number(match[1]), Number(match[2]) - 1, Number(match[3]));
	if (
		date.getUTCFullYear() !== Number(match[1]) ||
		date.getUTCMonth() !== Number(match[2]) - 1 ||
		date.getUTCDate() !== Number(match[3])
	)
		return undefined;
	return dateFromZonedFields(date, normalizeTimeZone(timeZone));
}

/** Split free text into phrases ("..."), negations (-word) and plain terms. */
export function tokenizeSearchText(text: string): SearchToken[] {
	const tokens: SearchToken[] = [];
	const re = /(-?)"([^"]+)"|(-?)(\S+)/g;
	let match: RegExpExecArray | null;
	while ((match = re.exec(text))) {
		if (match[2] !== undefined) {
			const term = match[2].trim();
			if (term) tokens.push({ term, negate: match[1] === "-", phrase: true });
		} else {
			const term = match[4].replace(/^-+/, "").trim();
			if (term) tokens.push({ term, negate: match[3] === "-", phrase: false });
		}
	}
	return tokens;
}

/** FTS5 string literal: double quotes doubled, so user input can never alter the query grammar. */
function ftsString(value: string): string {
	return `"${value.replace(/"/g, '""')}"`;
}

/**
 * One term. Phrases match whole words; plain terms match by prefix so "inv"
 * finds "invoice". Punctuation FTS5 treats as separators is normalised to
 * spaces first, so "maya@acme.test" becomes the phrase "maya acme test".
 */
function ftsTerm(term: string, phrase: boolean, minPrefixLength = 1): string {
	const cleaned = term
		.replace(/[^\p{L}\p{N}\s]+/gu, " ")
		.replace(/\s+/g, " ")
		.trim();
	if (!cleaned) return "";
	if (phrase || cleaned.includes(" ")) {
		// A multi-word prefix query needs the last word starred, which FTS5 only
		// allows inside a phrase as `"a b" *`; keep it simple and require whole words.
		return ftsString(cleaned);
	}
	// A word shorter than `minPrefixLength` is a whole word: a one-letter prefix would expand to every indexed term.
	if ([...cleaned].length < minPrefixLength) return ftsString(cleaned);
	return `${ftsString(cleaned)}*`;
}

/**
 * Build the FTS5 MATCH expression. Column filters restrict a term to one
 * column; free text is ANDed across the whole row. Returns null when there is
 * nothing to match, so callers skip the index entirely.
 */
export function buildFtsMatch(parsed: ParsedSearchQuery): string | null {
	const parts: string[] = [];

	for (const token of tokenizeSearchText(parsed.text)) {
		const expr = ftsTerm(token.term, token.phrase);
		if (!expr) continue;
		parts.push(token.negate ? `NOT ${expr}` : expr);
	}
	const column = (name: string, value: string | undefined) => {
		if (!value) return;
		const terms = tokenizeSearchText(value)
			.map((token) => ftsTerm(token.term, token.phrase))
			.filter(Boolean);
		if (terms.length === 0) return;
		parts.push(`${name} : (${terms.join(" AND ")})`);
	};
	column("subject", parsed.subject);
	column("from_addr", parsed.from);
	// An exact sender (conditions.ts checks it on the row) still narrows by the index first.
	column("from_addr", parsed.fromAddress);
	column("{to_addr cc_addr}", parsed.to);

	if (parts.length === 0) return null;
	// FTS5 has no unary NOT: "a NOT b" is binary. A leading negation is turned
	// into "match anything" minus the term.
	const positives = parts.filter((part) => !part.startsWith("NOT "));
	const negatives = parts.filter((part) => part.startsWith("NOT ")).map((part) => part.slice(4));
	const base = positives.length > 0 ? positives.join(" AND ") : `${ftsString("")}*`;
	return negatives.length > 0 ? `(${base}) NOT (${negatives.join(" OR ")})` : base;
}

/**
 * Scripts written without spaces between words. `unicode61` indexes a whole run of letters as one token, so the
 * index cannot find "会議" inside "東京都の会議について"; a term holding such a character is matched as a substring.
 */
const UNSPACED_SCRIPT =
	/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Thai}\p{Script=Lao}\p{Script=Khmer}\p{Script=Myanmar}]/u;

/** What a JMAP text value (`Email/query` `text` and `body`, RFC 8621 §4.4.1) asks of the index and of the columns. */
export type JmapTextTerms = {
	/** FTS5 MATCH expression, or null when no term is left for the index. */
	match: string | null;
	/** Terms the index cannot answer, each of which must occur as a substring. */
	substrings: string[];
};

/**
 * Splits a JMAP text value into words. Every word must occur; a word matches by prefix (a one-letter word as a whole
 * word, so a search-as-you-type "a" does not expand to every term), and a "quoted phrase" matches as whole words.
 * JMAP has no negation, so a leading `-` is just punctuation. `columns` restricts the index match to those columns,
 * none meaning all of them. A term in an unspaced script, or a value with no letter or digit at all, is a substring.
 */
export function buildJmapTextMatch(value: string, columns?: readonly string[]): JmapTextTerms {
	const indexed: string[] = [];
	const substrings: string[] = [];
	for (const token of tokenizeSearchText(value)) {
		const expr = ftsTerm(token.term, token.phrase, 2);
		if (UNSPACED_SCRIPT.test(token.term)) substrings.push(token.term);
		else if (expr) indexed.push(expr);
	}
	if (indexed.length === 0 && substrings.length === 0 && value.trim()) substrings.push(value.trim());
	const all = indexed.join(" AND ");
	return { match: !all ? null : columns?.length ? `{${columns.join(" ")}} : (${all})` : all, substrings };
}
