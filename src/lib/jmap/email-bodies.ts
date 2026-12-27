import type { messages } from "@/db/schema";
import { loadBodiesForApps, MessageBodyUnavailableError, offloadedBodySizes } from "@/lib/email/bodies";
import { JmapError } from "./errors";
import { KITE_BODY_UNAVAILABLE } from "./kite-utils";
import type { JmapContext } from "./types";

type MessageRow = typeof messages.$inferSelect;
/** `bodyUnavailable`: the text stands in for HTML that the store did not hand over now (`kite:bodyUnavailable`). */
type RowWithBody = MessageRow & { bodyUnavailable?: true };

/** Email properties that depend on the HTML; anything else reads only the row, so an offloaded body is not fetched. */
const BODY_PROPERTIES = new Set(["bodyStructure", "bodyValues", "textBody", "htmlBody", KITE_BODY_UNAVAILABLE]);

/**
 * The rows with what `properties` (null for all) need of their bodies, and the stored body sizes of rows without their HTML.
 *
 * While the store is out of reach the method answers `serverUnavailable`, the error that asks to try again (RFC 8620
 * §3.6.2), which ends when the outage does. One body that the store refuses while it answers must not do that: it may be
 * refused for good, and apps repeat the whole request (jmap-js) before anything newer. Leaving its id out of the answer is
 * no way out either: RFC 8620 §5.1 knows only `list` and `notFound`, and an app that is sent less than it asked for moves
 * its state on and never learns of that mail (Ltt.rs). So every row comes back, that one with its text and marked.
 */
export async function withBodies(
	ctx: JmapContext,
	rows: MessageRow[],
	properties: readonly string[] | null,
): Promise<{ rows: RowWithBody[]; sizes: Map<string, number> }> {
	if (properties && !properties.some((name) => BODY_PROPERTIES.has(name))) {
		const sizes = properties.includes("size") ? await offloadedBodySizes(ctx.env, rows) : new Map<string, number>();
		return { rows, sizes };
	}
	try {
		return await loadBodiesForApps(ctx.env, rows);
	} catch (error) {
		if (!(error instanceof MessageBodyUnavailableError)) throw error;
	}
	throw new JmapError("serverUnavailable", "The mail storage cannot be reached right now. Try again in a moment.");
}
