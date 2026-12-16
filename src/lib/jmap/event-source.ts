import { bearerAppToken } from "@/lib/api/app-token";
import type { ApiAuthResult } from "@/lib/api/key-auth-types";
import { hashOAuthToken } from "@/lib/mcp/oauth/utils";
import { wakesStream, type RealtimeCredential } from "@/lib/realtime/hub-utils";
import { subscribeToHub } from "@/lib/realtime/subscribe";
import { corsHeaders } from "./errors";
import { currentEmailState, getMailboxState } from "./state";
import { STREAM_RECHECK_MS, streamCredentialCheck } from "./stream-auth";
import type { JmapContext } from "./types";

/** The credential the stream subscribes to the hub with: the app token (by its hash) or the key's id. */
async function hubCredential(request: Request, auth: ApiAuthResult): Promise<RealtimeCredential | null> {
	if (auth.app) {
		const token = bearerAppToken(request);
		return token ? { kind: "app", key: await hashOAuthToken(token), scopes: [...auth.app.scopes] } : null;
	}
	return auth.keyId ? { kind: "key", key: auth.keyId, scopes: [] } : null;
}

interface StreamIo {
	ping: number;
	write(event: "state" | "ping", data: string): void;
	end(): void;
	onStop(cleanup: () => void): void;
	stopped(): boolean;
}

/**
 * Server-sent events (`/jmap/eventsource`): the current states on connect, then again whenever they move.
 *
 * The stream subscribes to the user's realtime hub with the credential it opened with (B3 of the macOS plan). The hub
 * pushes new mail at once and `revision` when anything else in the mail changed, from one check per user however many
 * streams and devices are open (`REALTIME_WATCH_MS`), and closes the subscription once the credential ended (a revoked
 * or expired token, a deleted key, a disabled account), which ends the stream. The stream reads the state only when the
 * hub says something changed; every `ping` seconds (default 30, minimum 10) it sends a keep-alive `ping` that reads
 * nothing. Without a hub to reach (`subscribeToHub` answers null) it falls back to reading the state every `ping`
 * seconds and checking the credential itself (`pollStates`).
 */
export function eventSource(
	env: CloudflareEnv,
	request: Request,
	ctx: JmapContext,
	auth: ApiAuthResult,
	url: URL,
): Response {
	const ping = Math.max(Number(url.searchParams.get("ping") || 30), 10);
	const closeAfter = url.searchParams.get("closeafter") === "state";
	const encoder = new TextEncoder();
	const cleanups: (() => void)[] = [];
	let stopped = false;
	const stop = () => {
		stopped = true;
		for (const cleanup of cleanups.splice(0)) cleanup();
	};

	const stream = new ReadableStream<Uint8Array>({
		async start(controller) {
			const io: StreamIo = {
				ping,
				write: (event, data) => {
					if (!stopped) controller.enqueue(encoder.encode(`event: ${event}\ndata: ${data}\n\n`));
				},
				end: () => {
					if (stopped) return;
					stop();
					try {
						controller.close();
					} catch {
						// The stream already failed or the client left.
					}
				},
				onStop: (cleanup) => {
					if (stopped) cleanup();
					else cleanups.push(cleanup);
				},
				stopped: () => stopped,
			};
			let last = "";
			/** Writes the states when they moved; true when it did. */
			const emitState = async (): Promise<boolean> => {
				// Read again on every check: the stream's context outlives any one state.
				const email = await currentEmailState(ctx);
				const mailbox = await getMailboxState(ctx, email);
				const state = `${mailbox}|${email}`;
				if (stopped || state === last) return false;
				last = state;
				const changed = { [ctx.accountId]: { Mailbox: mailbox, Email: email, Thread: email } };
				io.write("state", JSON.stringify({ "@type": "StateChange", changed }));
				if (closeAfter) io.end();
				return true;
			};
			const live = await followHub(env, request, ctx, auth, io, emitState);
			if (!live) await pollStates(io, emitState, streamCredentialCheck(env, request, auth));
		},
		cancel() {
			stop();
		},
	});
	return new Response(stream, {
		headers: {
			"Content-Type": "text/event-stream",
			"Cache-Control": "no-store",
			Connection: "keep-alive",
			...corsHeaders(),
		},
	});
}

/** The stream on the hub; false when there is no hub to reach. */
async function followHub(
	env: CloudflareEnv,
	request: Request,
	ctx: JmapContext,
	auth: ApiAuthResult,
	io: StreamIo,
	emitState: () => Promise<boolean>,
): Promise<boolean> {
	const credential = await hubCredential(request, auth);
	if (!credential) return false;
	// One read at a time: events that arrive while the state is read ask for one more read after it.
	let reading: Promise<void> | null = null;
	let again = false;
	const refresh = () => {
		if (reading) {
			again = true;
			return;
		}
		reading = (async () => {
			do {
				again = false;
				await emitState();
			} while (again && !io.stopped());
		})()
			.catch(io.end)
			.finally(() => {
				reading = null;
			});
	};
	// Subscribed before the first read, so a change in between is not missed.
	const hub = await subscribeToHub(env, auth.userId, credential, {
		message: (text) => {
			if (wakesStream(text)) refresh();
		},
		closed: io.end,
	});
	if (!hub) return false;
	io.onStop(() => hub.close());
	try {
		await emitState();
	} catch {
		// A failed first read ends the stream, and with it the subscription.
		io.end();
		return true;
	}
	if (io.stopped()) return true;
	const timer = setInterval(() => io.write("ping", `{"interval": ${io.ping}}`), io.ping * 1000);
	io.onStop(() => clearInterval(timer));
	return true;
}

/**
 * The stream without a hub: reads the states every `ping` seconds and writes them when they moved, else a `ping`.
 * `stillAuthorized` runs at most once every `STREAM_RECHECK_MS` and at least that often: on a timer set for the moment
 * the next check is due (so a check one of the reads made pushes it back, and none is ever skipped), and before a read
 * when one is due. A failed check, state read or credential ends the stream.
 */
async function pollStates(io: StreamIo, emitState: () => Promise<boolean>, stillAuthorized: () => Promise<boolean>) {
	let checkedAt = Date.now();
	let checking: Promise<boolean> | null = null;
	const authorized = (): Promise<boolean> => {
		if (checking) return checking;
		if (Date.now() - checkedAt < STREAM_RECHECK_MS) return Promise.resolve(true);
		checkedAt = Date.now();
		checking = stillAuthorized().finally(() => {
			checking = null;
		});
		return checking;
	};
	let timer: ReturnType<typeof setTimeout> | null = null;
	let recheck: ReturnType<typeof setTimeout> | null = null;
	io.onStop(() => {
		if (timer) clearTimeout(timer);
		if (recheck) clearTimeout(recheck);
	});
	const scheduleRecheck = () => {
		if (io.stopped()) return;
		recheck = setTimeout(
			() => void authorized().then((ok) => (ok ? scheduleRecheck() : io.end()), io.end),
			Math.max(0, checkedAt + STREAM_RECHECK_MS - Date.now()),
		);
	};
	const read = async () => {
		if (!(await authorized())) return io.end();
		if (!(await emitState()) && !io.stopped()) io.write("ping", `{"interval": ${io.ping}}`);
		if (!io.stopped()) timer = setTimeout(() => void read().catch(io.end), io.ping * 1000);
	};
	await read();
	if (!io.stopped()) scheduleRecheck();
}
