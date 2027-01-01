import { and, count, eq, inArray, isNotNull, sql, type SQL } from "drizzle-orm";
import { getDb, type AppDatabase } from "@/db";
import { queryInChunks } from "@/db/chunk-utils";
import { messages } from "@/db/schema";
import { messageBodyKeys } from "@/db/schema/message-bodies";
import { missingColumnFromError } from "@/lib/auth/user-lookup-utils";
import { createLogger } from "@/lib/logger.mjs";
import {
	foundOrGone,
	isAnswerAboutObject,
	ObjectRefusedError,
	ObjectUnreadableError,
	reachObject,
	reachObjectOnly,
	StorageOutOfReachError,
} from "@/lib/storage/out-of-reach";
import { htmlBodyObjectKey, isHtmlBodyObjectKey, withoutDerivedText, type HtmlBodyOffload } from "./bodies-utils";
import { databaseKey } from "@/lib/d1-session-utils";
import type { HtmlBodyMissing } from "./body-types";

const logger = createLogger("bodies");

/** Object reads in flight per call: a conversation or a JMAP page can hold many offloaded messages. */
const BODY_READ_CONCURRENCY = 8;

const KEY_COLUMN = "html_body_key";

/**
 * `"messages"."html_body_key"`. D1 reads an unknown bare double-quoted name as a string literal, so only the
 * table-qualified name fails, as it must, before migration 0074 (see `src/lib/db/pending-columns.ts`).
 */
const keyColumn = sql<string | null>`${messageBodyKeys}.${sql.identifier(KEY_COLUMN)}`;

type BodyRow = { id: string; htmlBody: string | null; textBody?: string | null };

/** Why a message has only its text body: its HTML is no longer stored, or the store does not hand it over. */
export type TextOnlyReason = "gone" | "unreadable";

export type LoadBodiesOptions = {
	/**
	 * The reader reads `textBody || htmlToReadableText(htmlBody)` and nothing else of the HTML, so rows with a text
	 * body need no object read. An offloaded row always keeps one (`planHtmlBodyOffload`), which for a message
	 * without a text part is that same readable text.
	 */
	textFirst?: boolean;
	/**
	 * Throw `MessageBodyUnavailableError` while the store that may hold the object is out of reach, instead of showing
	 * the text body, for a reader whose output is kept (the mbox export). An object that is gone (a restore without the
	 * bucket) still shows the text body, since waiting does not bring it back. One the store does not hand over shows it
	 * only to a reader with `onTextOnly`, which says so; for any other it throws `ObjectUnreadableError`.
	 */
	strict?: boolean;
	/**
	 * Called with the id of each row that shows its text body, and why, so the output can say so. Without `strict` nothing
	 * throws and a failed read asks the store nothing more, so a reader waits no longer than it did.
	 * `lasting` is false when reading it again later may work. `storedSize` is the bytes of both bodies when it was stored.
	 */
	onTextOnly?: (id: string, why: TextOnlyReason, lasting: boolean, storedSize: number | null) => void;
	/** A store that still answers a lookup is never out of reach (`reachObjectOnly`). Needs `strict`. */
	perObject?: boolean;
	/**
	 * `offloadedMessageIds` of the rows, when the caller read it next to the rows themselves instead of after them.
	 * Only ids among the rows that still have no HTML body are read.
	 */
	offloaded?: readonly string[];
};

/** An offloaded HTML body could not be read from the Mail store; reading again may work. */
export class MessageBodyUnavailableError extends StorageOutOfReachError {
	constructor(
		readonly messageId: string,
		options?: { cause?: unknown },
	) {
		super({ ...options, message: "A message body could not be read from the Mail store" });
		this.name = "MessageBodyUnavailableError";
	}
}

function isMissingKeyColumn(error: unknown): boolean {
	return missingColumnFromError(error) === KEY_COLUMN;
}

/**
 * The rows among `ids` whose HTML body is in the Mail store; none before migration 0074. Whoever stores a body there
 * leaves a text body in the row, empty when the HTML holds no words. A key beside no text body at all is a draft that
 * was emptied by a release that left the key behind: its writer removed that HTML, and it must not come back.
 */
export async function offloadedBodies(
	env: CloudflareEnv,
	ids: string[],
): Promise<{ id: string; size: number | null }[]> {
	const db = getDb(env);
	try {
		const rows = await queryInChunks(ids, (chunk) =>
			db
				.select({ id: messageBodyKeys.id, key: keyColumn, size: messageBodyKeys.bodySize })
				.from(messageBodyKeys)
				.where(and(inArray(messageBodyKeys.id, chunk), isNotNull(keyColumn), isNotNull(messageBodyKeys.textBody))),
		);
		return rows.filter((row) => isHtmlBodyObjectKey(row.id, row.key));
	} catch (error) {
		if (isMissingKeyColumn(error)) return [];
		throw error;
	}
}

/** The ids among `ids` whose HTML body is in the Mail store; none before migration 0074. */
export async function offloadedMessageIds(env: CloudflareEnv, ids: string[]): Promise<string[]> {
	return (await offloadedBodies(env, ids)).map((row) => row.id);
}

type ReadBody = { html: string } | { why: TextOnlyReason; lasting: boolean };

async function readBody(
	env: CloudflareEnv,
	id: string,
	{ strict = false, onTextOnly, perObject }: LoadBodiesOptions,
): Promise<ReadBody> {
	const key = htmlBodyObjectKey(id);
	const text = async () => (await env.BUCKET.get(key))?.text() ?? null;
	const reach = () => (perObject ? reachObjectOnly : reachObject)(env.BUCKET, key, text);
	try {
		// The text is part of the read, so a body that breaks off on its way is told from a store that went away too.
		const html = await (strict || onTextOnly ? foundOrGone(env, key, strict ? reach : text) : text());
		return html === null ? { why: "gone", lasting: true } : { html };
	} catch (error) {
		logger.warn("bodies.read_failed", { key, error: error instanceof Error ? error.message : String(error) });
		const refused = error instanceof ObjectUnreadableError;
		if (!strict || (refused && onTextOnly))
			return { why: "unreadable", lasting: error instanceof ObjectRefusedError || isAnswerAboutObject(error) };
		if (refused) throw error;
		throw new MessageBodyUnavailableError(id, { cause: error });
	}
}

/** The HTML bodies of `ids` by message id, a few object reads at a time; the first that fails a `strict` read ends it. */
async function readBodies(
	env: CloudflareEnv,
	stored: { id: string; size: number | null }[],
	options: LoadBodiesOptions,
): Promise<Map<string, string>> {
	const html = new Map<string, string>();
	const queue = [...stored];
	const worker = async () => {
		for (let next = queue.shift(); next; next = queue.shift()) {
			const { id, size } = next;
			const body = await readBody(env, id, options).catch((error: unknown) => {
				queue.length = 0;
				throw error;
			});
			if ("html" in body) html.set(id, body.html);
			else options.onTextOnly?.(id, body.why, body.lasting, size);
		}
	};
	await Promise.all(Array.from({ length: Math.min(BODY_READ_CONCURRENCY, queue.length) }, worker));
	return html;
}

/**
 * The one way to read message bodies: `rows` with `htmlBody` filled in for messages whose HTML was offloaded to
 * the Mail store (imported mail over `BODY_OFFLOAD_BYTES`), and the text body the import derived from that HTML
 * set back to null, so an offloaded message reads exactly like one stored inline. Every other row is returned as
 * it is, and so is an offloaded row whose object is gone (a restore without the bucket), which shows its text.
 */
export async function loadMessageBodies<T extends BodyRow>(
	env: CloudflareEnv,
	rows: T[],
	options: LoadBodiesOptions = {},
): Promise<T[]> {
	const candidates = rows.filter((row) => row.htmlBody === null && !(options.textFirst && row.textBody));
	if (candidates.length === 0) return rows;
	const known = options.offloaded ? new Set(options.offloaded) : null;
	const stored = known
		? candidates.filter((row) => known.has(row.id)).map((row) => ({ id: row.id, size: null }))
		: await offloadedBodies(
				env,
				candidates.map((row) => row.id),
			);
	if (stored.length === 0) return rows;
	const html = await readBodies(env, stored, options);
	return rows.map((row) => {
		const body = row.htmlBody === null ? html.get(row.id) : undefined;
		return body === undefined ? row : withoutDerivedText({ ...row, htmlBody: body }, body);
	});
}

/**
 * `loadMessageBodies` for an app that keeps what it gets (JMAP, the API). An outage throws
 * `MessageBodyUnavailableError`, which ends when the outage does. A store that answers but does not hand over some
 * bodies may go on refusing them for good, so those messages show their text, holding up nothing, and carry
 * `bodyUnavailable` for the answer to say so. A body that is gone, or archived, shows its text without it; `sizes` has
 * the size of each such message as stored, so it does not depend on what was read.
 */
export async function loadBodiesForApps<T extends BodyRow>(
	env: CloudflareEnv,
	rows: T[],
): Promise<{ rows: (T & { bodyUnavailable?: true })[]; sizes: Map<string, number> }> {
	const unavailable = new Set<string>();
	const sizes = new Map<string, number>();
	const loaded = await loadMessageBodies(env, rows, {
		strict: true,
		perObject: true,
		onTextOnly: (id, _why, lasting, storedSize) => {
			if (!lasting) unavailable.add(id);
			if (storedSize !== null) sizes.set(id, storedSize);
		},
	});
	const marked = loaded.map((row) => (unavailable.has(row.id) ? { ...row, bodyUnavailable: true as const } : row));
	return { rows: marked, sizes };
}

/**
 * `loadMessageBodies` for the web reader, which shows the text while the HTML cannot be read. Such a row says so, because
 * a reply or a forward made from it would quote the text alone: `unavailable` when reading again later may work, `gone`
 * when the HTML is no longer stored, or archived.
 */
export async function loadBodiesForReader<T extends BodyRow>(
	env: CloudflareEnv,
	rows: T[],
	options: Pick<LoadBodiesOptions, "offloaded"> = {},
): Promise<(T & { htmlBodyMissing?: HtmlBodyMissing })[]> {
	const missing = new Map<string, HtmlBodyMissing>();
	const loaded = await loadMessageBodies(env, rows, {
		...options,
		onTextOnly: (id, _why, lasting) => missing.set(id, lasting ? "gone" : "unavailable"),
	});
	if (!missing.size) return loaded;
	return loaded.map((row) => (missing.has(row.id) ? { ...row, htmlBodyMissing: missing.get(row.id) } : row));
}

/** The bytes of both bodies of the rows whose HTML is in the Mail store, by message id, without reading it. */
export async function offloadedBodySizes(env: CloudflareEnv, rows: BodyRow[]): Promise<Map<string, number>> {
	const ids = rows.filter((row) => row.htmlBody === null).map((row) => row.id);
	return new Map((await offloadedBodies(env, ids)).flatMap(({ id, size }) => (size === null ? [] : [[id, size]])));
}

/** How many of the messages in `scope` have their HTML body in the Mail store; none before migration 0074. */
export async function countOffloadedBodies(db: AppDatabase, scope: SQL | undefined): Promise<number> {
	try {
		// `keyColumn` is a column of the same table, so the query needs no join (which SQLite could not tell apart).
		const [row] = await db
			.select({ total: count() })
			.from(messages)
			.where(and(scope, isNotNull(keyColumn)));
		return Number(row?.total ?? 0);
	} catch (error) {
		if (isMissingKeyColumn(error)) return 0;
		throw error;
	}
}

/** `loadMessageBodies` for one row. */
export async function loadMessageBody<T extends BodyRow>(
	env: CloudflareEnv,
	row: T,
	options: LoadBodiesOptions = {},
): Promise<T> {
	const [loaded] = await loadMessageBodies(env, [row], options);
	return loaded;
}

const offloadReady = new WeakSet<object>();

/**
 * Whether bodies can be offloaded: the database has `html_body_key` (migration 0074). Until then imported HTML
 * stays in the row. A positive answer is kept for the database binding; a negative one is asked again.
 */
export async function canOffloadHtmlBodies(env: CloudflareEnv): Promise<boolean> {
	if (offloadReady.has(databaseKey(env.DB))) return true;
	try {
		await getDb(env).select({ key: keyColumn }).from(messageBodyKeys).limit(0);
		offloadReady.add(databaseKey(env.DB));
		return true;
	} catch (error) {
		if (isMissingKeyColumn(error)) return false;
		throw error;
	}
}

/** Writes an offloaded HTML body to the Mail store. Done before the row exists, so a crash leaves an orphan object. */
export async function putOffloadedHtmlBody(env: CloudflareEnv, offload: HtmlBodyOffload): Promise<void> {
	await env.BUCKET.put(offload.key, offload.html, { httpMetadata: { contentType: "text/html; charset=utf-8" } });
}

/** The statement recording an offloaded body on its row, to run in one batch with the row's insert. */
export function recordOffloadedHtmlBody(db: AppDatabase, messageId: string, offload: HtmlBodyOffload) {
	return db
		.update(messageBodyKeys)
		.set({ htmlBodyKey: offload.key, bodySize: offload.bodySize })
		.where(eq(messageBodyKeys.id, messageId));
}

/**
 * The statement for a save that rewrites a message's bodies, to run in one batch with it (only once
 * `canOffloadHtmlBodies`): what the Mail store holds is an older version from then on, and must not come back when the
 * new one has no HTML. The object goes with the message (`deleteMessageWithObjects`). The save stands right before it in
 * the batch: one that changed no row, because the message changed meanwhile, leaves the stored HTML as it is.
 */
export function forgetOffloadedHtmlBody(db: AppDatabase, messageId: string) {
	return db
		.update(messageBodyKeys)
		.set({ htmlBodyKey: null, bodySize: null })
		.where(and(eq(messageBodyKeys.id, messageId), sql`changes() > 0`));
}
