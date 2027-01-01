import type { ServerOptions } from "ws";
import { createLogger } from "@/lib/logger.mjs";

/**
 * What the self-hosted server accepts on a live connection (`/api/realtime`).
 *
 * A client sends two things: `ping`, and `{"type":"ping","revision":…}` with the revision it was last given, which
 * lists every mailbox the person can read (`getUserMailRevision`) at about 50 to 70 bytes each. 256 KB holds more than
 * 3,500 mailboxes. A browser may split a large message over a few frames, and so may a proxy; 64 leaves ample room. A
 * message over a limit closes its own connection (1009 for the size, 1008 for the frames), and the client connects again.
 */
export const LIVE_CONNECTION_OPTIONS = {
	noServer: true,
	maxPayload: 256 * 1024,
	maxFragments: 64,
	// Off on purpose: these messages are short, and compressing them costs memory for every open connection.
	perMessageDeflate: false,
} satisfies ServerOptions;

const WARNING_INTERVAL_MS = 60_000;
/** Kinds of error counted apart; any further one shares the count of its event, so the list stays short. */
const MAX_WARNING_KINDS = 100;

function kindOf(event: string, error: unknown): string {
	if (!(error instanceof Error)) return `${event} ${typeof error}`;
	return `${event} ${error.name} ${String((error as NodeJS.ErrnoException).code ?? "")}`;
}

/**
 * A warning at most once a minute per event and kind of error (its type and code), with how many were left out since.
 * Kinds are counted apart, so that one that keeps coming does not hide another.
 */
export function createOccasionalWarning(
	logger: Pick<ReturnType<typeof createLogger>, "warn"> = createLogger("realtime"),
	now: () => number = Date.now,
) {
	const kinds = new Map<string, { at: number; skipped: number }>();
	return (event: string, error: unknown, fields: { traceId?: string } = {}) => {
		const own = kindOf(event, error);
		const kind = kinds.has(own) || kinds.size < MAX_WARNING_KINDS ? own : event;
		const last = kinds.get(kind);
		if (last && now() - last.at < WARNING_INTERVAL_MS) {
			last.skipped += 1;
			return;
		}
		kinds.set(kind, { at: now(), skipped: 0 });
		logger.warn(event, { error, skipped: last?.skipped ?? 0, ...fields });
	};
}
