import type { ServerOptions } from "ws";
import { createLogger } from "@/lib/logger.mjs";

/**
 * What the self-hosted server accepts on a live connection (`/api/realtime`).
 *
 * A client sends two things: `ping`, and `{"type":"ping","revision":…}` with the revision it was last given, which
 * lists every mailbox the person can read (`getUserMailRevision`) at about 50 to 70 bytes each. 256 KB holds more than
 * 3,500 mailboxes. Clients send a message as one frame; the room above that is for a proxy that splits it. A message
 * over a limit closes its own connection (1009 for the size, 1008 for the frames), and the client connects again.
 */
export const LIVE_CONNECTION_OPTIONS = {
	noServer: true,
	maxPayload: 256 * 1024,
	maxFragments: 64,
	// Off on purpose: these messages are short, and compressing them costs memory for every open connection.
	perMessageDeflate: false,
} satisfies ServerOptions;

const WARNING_INTERVAL_MS = 60_000;

/** A warning at most once a minute per event, with how many were left out since; the error's type and code only. */
export function createOccasionalWarning(
	logger: Pick<ReturnType<typeof createLogger>, "warn"> = createLogger("realtime"),
	now: () => number = Date.now,
) {
	const events = new Map<string, { at: number; skipped: number }>();
	return (event: string, error: unknown) => {
		const last = events.get(event);
		if (last && now() - last.at < WARNING_INTERVAL_MS) {
			last.skipped += 1;
			return;
		}
		events.set(event, { at: now(), skipped: 0 });
		logger.warn(event, { error, skipped: last?.skipped ?? 0 });
	};
}

export const warnAboutLiveConnection = createOccasionalWarning();
