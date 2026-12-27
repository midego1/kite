import type { messages } from "@/db/schema";
import { loadBodiesForApps, MessageBodyUnavailableError, offloadedBodySizes } from "@/lib/email/bodies";
import { JmapError } from "./errors";
import type { JmapContext } from "./types";

type MessageRow = typeof messages.$inferSelect;

/** Email properties built from the HTML; anything else reads only the row, so an offloaded body is not fetched. */
const BODY_PROPERTIES = new Set(["bodyStructure", "bodyValues", "textBody", "htmlBody"]);

/**
 * The rows with what `properties` (null for all) need of their bodies, and the body sizes of rows read without them.
 *
 * An app may keep what it gets for good, so the text of a formatted mail is never answered in its place while its HTML
 * may still come. While the store is out of reach the method answers `serverUnavailable`, the error that asks to try
 * again (RFC 8620 §3.6.2). When the store answers but does not hand over some of the bodies, those rows are left out,
 * so one mail does not hold up the others; only when nothing else is left the method answers the error.
 */
export async function withBodies(ctx: JmapContext, rows: MessageRow[], properties: readonly string[] | null) {
	if (properties && !properties.some((name) => BODY_PROPERTIES.has(name))) {
		const sizes = properties.includes("size") ? await offloadedBodySizes(ctx.env, rows) : new Map<string, number>();
		return { rows, sizes };
	}
	try {
		const loaded = await loadBodiesForApps(ctx.env, rows);
		const readable = loaded.rows.filter((row) => !loaded.unavailable.has(row.id));
		if (readable.length || !rows.length) return { rows: readable, sizes: new Map<string, number>() };
	} catch (error) {
		if (!(error instanceof MessageBodyUnavailableError)) throw error;
	}
	throw new JmapError("serverUnavailable", "The mail storage cannot be reached right now. Try again in a moment.");
}
