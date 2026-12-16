import {
	and,
	asc,
	desc,
	eq,
	exists,
	gt,
	gte,
	inArray,
	isNotNull,
	isNull,
	like,
	lt,
	ne,
	not,
	or,
	sql,
} from "drizzle-orm";
import type { Column, SQL } from "drizzle-orm";
import { messageAttachments, messages } from "@/db/schema";
import { KEYWORD_DRAFT, KEYWORD_FLAGGED, KEYWORD_SEEN } from "./constants";
import { invalidArguments, unsupportedFilter } from "./errors";
import { normalizeMessageId } from "@/lib/email/threading";
import { ftsRowidCondition } from "@/lib/search/fts-condition";
import { buildJmapTextMatch } from "@/lib/search/query-utils";
import { decodeMailboxRef, roleToStatus } from "./ids";
import { SCREENING_STATUS } from "@/lib/screener/screener-utils";
import type { Comparator, Filter, FilterCondition, MailboxRef } from "./types";

/** The SQL predicate for "is in this JMAP Mailbox". */
export function mailboxRefCondition(ref: MailboxRef): SQL {
	const base = eq(messages.mailboxId, ref.mailboxId);
	if (ref.kind === "account") return base;
	if (ref.kind === "folder") return and(base, eq(messages.folderId, ref.folderId))!;
	const status = roleToStatus(ref.role);
	if (ref.role === "inbox") return and(base, eq(messages.status, status), isNull(messages.folderId))!;
	if (ref.role === "sent")
		return and(base, inArray(messages.status, ["sent", "queued", "failed"]), isNull(messages.folderId))!;
	return and(base, eq(messages.status, status), isNull(messages.folderId))!;
}

function keywordCondition(keyword: string, present: boolean): SQL {
	switch (keyword) {
		case KEYWORD_SEEN:
			return present
				? or(eq(messages.read, true), eq(messages.direction, "outbound"))!
				: and(eq(messages.read, false), eq(messages.direction, "inbound"))!;
		case KEYWORD_FLAGGED:
			return eq(messages.starred, present);
		case KEYWORD_DRAFT:
			return present ? eq(messages.status, "draft") : ne(messages.status, "draft");
		default:
			// Unknown keywords are never set, so "has" matches nothing and "not" matches all.
			return present ? sql`0` : sql`1`;
	}
}

function likeEscape(value: string): string {
	return value.replace(/[%_\\]/g, (char) => `\\${char}`);
}

function likePattern(value: string): string {
	return `%${likeEscape(value)}%`;
}

/**
 * RFC 8621 §4.4.1 `header`: `[name]` means the header is present, `[name, value]`
 * that its value equals that string. Only the headers Kite keeps as columns
 * can be matched, and Message-IDs compare without their angle brackets because
 * inbound rows store them with and outbound rows without.
 */
function headerCondition(header: string[]): SQL {
	if (!Array.isArray(header) || header.length < 1 || header.length > 2 || typeof header[0] !== "string") {
		throw invalidArguments("header must be [name] or [name, value]");
	}
	const name = header[0].trim().toLowerCase();
	const value = header.length === 2 ? normalizeMessageId(String(header[1])) : null;
	switch (name) {
		case "message-id":
			if (header.length === 1) return isNotNull(messages.providerMessageId);
			return value ? inArray(messages.providerMessageId, [value, `<${value}>`]) : sql`0`;
		case "in-reply-to":
			if (header.length === 1) return isNotNull(messages.inReplyTo);
			return value ? inArray(messages.inReplyTo, [value, `<${value}>`]) : sql`0`;
		case "references":
			if (header.length === 1) return isNotNull(messages.references);
			// The column is the space-joined chain, so pad both sides to match whole ids only.
			return value ? like(sql`' ' || coalesce(${messages.references}, '') || ' '`, `% ${likeEscape(value)} %`) : sql`0`;
		default:
			throw unsupportedFilter(`Cannot filter on the ${header[0]} header`);
	}
}

/** How a query measures messages; `bodySizeColumn` once migration 0074 added `messages.body_size`. */
export type QuerySizing = { bodySizeColumn: boolean };

/**
 * A message's size the way Email/get counts it (`buildEmailObject`): the UTF-8 bytes of its text and HTML bodies
 * plus its attachments. An offloaded row has no HTML in D1, so its body bytes come from `body_size`, recorded at
 * import; casting to a blob makes `length` count bytes rather than characters.
 */
function messageSizeSql(sizing: QuerySizing): SQL {
	const inline = sql`length(cast(coalesce(${messages.textBody}, '') as blob)) + length(cast(coalesce(${messages.htmlBody}, '') as blob))`;
	const bodies = sizing.bodySizeColumn ? sql`coalesce(${messages}.${sql.identifier("body_size")}, ${inline})` : inline;
	return sql`(${bodies} + (SELECT coalesce(sum(${messageAttachments.size}), 0) FROM ${messageAttachments} WHERE ${messageAttachments.messageId} = ${messages.id}))`;
}

/** Index columns `body` searches: the text part and the HTML (`messages_fts`, migration 0030). */
const BODY_COLUMNS = ["text_body", "html_body"] as const;

/** The condition for one JMAP text value over `columns`: the index for words, a substring match for the rest. */
function textMatchCondition(value: string, indexColumns: readonly string[] | undefined, columns: Column[]): SQL {
	const { match, substrings } = buildJmapTextMatch(value, indexColumns);
	const parts: SQL[] = match ? [ftsRowidCondition(match)] : [];
	for (const term of substrings) parts.push(or(...columns.map((column) => like(column, likePattern(term))))!);
	return and(...parts)!;
}

/**
 * `body` (RFC 8621 §4.4.1): the text in the body parts. It reads the full-text index, which holds what D1 keeps: the
 * text part and the HTML, or for HTML offloaded at import the row's text body (the text part, or the readable text
 * of the HTML).
 */
function bodyCondition(value: string): SQL {
	return textMatchCondition(value, BODY_COLUMNS, [messages.textBody, messages.htmlBody]);
}

/** The urn:kite:app conditions (`kite:screening`: held in the Screener or not). */
function kiteConditions(condition: FilterCondition): SQL[] {
	const screening = condition["kite:screening"];
	if (screening === undefined) return [];
	if (typeof screening !== "boolean") throw invalidArguments("kite:screening must be true or false");
	return [screening ? eq(messages.status, SCREENING_STATUS) : ne(messages.status, SCREENING_STATUS)];
}

/**
 * `text`: the From, To, Cc and Subject fields and the body, through the full-text index. Each word of the value
 * may sit in a different field, the words must all occur, and a word matches the start of a word, so "inv" finds
 * "invoice" and a mid-word piece does not. Bcc is not in the index, so it is not searched.
 */
function textCondition(value: string): SQL {
	return textMatchCondition(value, undefined, [
		messages.subject,
		messages.fromAddr,
		messages.toAddr,
		messages.ccAddr,
		messages.textBody,
		messages.htmlBody,
	]);
}

function conditionToSql(condition: FilterCondition, accessible: Set<string>, sizing: QuerySizing): SQL[] {
	const parts: SQL[] = [];
	if (condition.inMailbox !== undefined) {
		const ref = decodeMailboxRef(condition.inMailbox);
		if (!ref || !accessible.has(ref.mailboxId)) throw invalidArguments(`Unknown mailbox ${condition.inMailbox}`);
		parts.push(mailboxRefCondition(ref));
	}
	if (condition.inMailboxOtherThan) {
		for (const id of condition.inMailboxOtherThan) {
			const ref = decodeMailboxRef(id);
			if (ref && accessible.has(ref.mailboxId)) parts.push(not(mailboxRefCondition(ref)));
		}
	}
	if (condition.before) parts.push(lt(messages.createdAt, new Date(condition.before)));
	if (condition.after) parts.push(gte(messages.createdAt, new Date(condition.after)));
	if (condition.hasKeyword) parts.push(keywordCondition(condition.hasKeyword, true));
	if (condition.notKeyword) parts.push(keywordCondition(condition.notKeyword, false));
	if (condition.someInThreadHaveKeyword) parts.push(keywordCondition(condition.someInThreadHaveKeyword, true));
	if (condition.allInThreadHaveKeyword) parts.push(keywordCondition(condition.allInThreadHaveKeyword, true));
	if (condition.noneInThreadHaveKeyword) parts.push(keywordCondition(condition.noneInThreadHaveKeyword, false));
	if (condition.from) parts.push(like(messages.fromAddr, likePattern(condition.from)));
	if (condition.to) parts.push(like(messages.toAddr, likePattern(condition.to)));
	if (condition.cc) parts.push(like(messages.ccAddr, likePattern(condition.cc)));
	if (condition.bcc) parts.push(like(messages.bccAddr, likePattern(condition.bcc)));
	if (condition.subject) parts.push(like(messages.subject, likePattern(condition.subject)));
	if (condition.body) parts.push(bodyCondition(condition.body));
	if (condition.text) parts.push(textCondition(condition.text));
	if (condition.header) parts.push(headerCondition(condition.header));
	if (condition.hasAttachment !== undefined) {
		const hasOne = exists(
			sql`(SELECT 1 FROM ${messageAttachments} WHERE ${messageAttachments.messageId} = ${messages.id} AND ${messageAttachments.disposition} = 'attachment')`,
		);
		parts.push(condition.hasAttachment ? hasOne : not(hasOne));
	}
	parts.push(...kiteConditions(condition));
	if (condition.minSize !== undefined) parts.push(gte(messageSizeSql(sizing), condition.minSize));
	if (condition.maxSize !== undefined) parts.push(lt(messageSizeSql(sizing), condition.maxSize));
	return parts;
}

/** FilterOperator trees become nested AND/OR/NOT; a bare condition is an AND of its fields. */
export function filterToSql(
	filter: Filter | null | undefined,
	accessible: Set<string>,
	sizing: QuerySizing = { bodySizeColumn: false },
): SQL | undefined {
	if (!filter) return undefined;
	if ("operator" in filter) {
		const children = (filter.conditions ?? [])
			.map((child) => filterToSql(child, accessible, sizing))
			.filter((part): part is SQL => !!part);
		if (children.length === 0) return undefined;
		if (filter.operator === "AND") return and(...children);
		if (filter.operator === "OR") return or(...children);
		if (filter.operator === "NOT") return not(and(...children)!);
		throw invalidArguments(`Unknown operator ${String(filter.operator)}`);
	}
	const parts = conditionToSql(filter, accessible, sizing);
	return parts.length ? and(...parts) : undefined;
}

/** RFC 8620 §5.5: a comparator with no `isAscending` sorts ascending. */
function isAscending(comparator: Comparator): boolean {
	return comparator.isAscending !== false;
}

export function sortToSql(
	sort: Comparator[] | null | undefined,
	sizing: QuerySizing = { bodySizeColumn: false },
): SQL[] {
	const comparators = sort && sort.length ? sort : [{ property: "receivedAt", isAscending: false }];
	const ordered = comparators.map((item) => {
		const direction = isAscending(item) ? asc : desc;
		switch (item.property) {
			case "receivedAt":
			case "sentAt":
				return direction(messages.createdAt);
			case "subject":
				return direction(messages.subject);
			case "from":
				return direction(messages.fromAddr);
			case "to":
				return direction(messages.toAddr);
			case "size":
				return direction(messageSizeSql(sizing));
			case "hasKeyword":
			case "allInThreadHaveKeyword":
			case "someInThreadHaveKeyword": {
				const keyword = (item as Comparator & { keyword?: string }).keyword ?? KEYWORD_SEEN;
				return direction(keyword === KEYWORD_FLAGGED ? messages.starred : messages.read);
			}
			default:
				throw invalidArguments(`Cannot sort by ${item.property}`);
		}
	});
	// Messages that tie on every comparator (one second's mail) still have one fixed order, so a page boundary never
	// repeats or skips one. It follows the first comparator, so `messages_inbox_page_idx` still serves the default sort.
	return [...ordered, (isAscending(comparators[0]) ? asc : desc)(messages.id)];
}

export { gt };
