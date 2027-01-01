import { getUserMailRevision } from "@/lib/realtime/revision";
import { liveCredentials, partitionBySession } from "@/lib/realtime/sessions";
import {
	credentialId,
	deliversTo,
	REALTIME_WATCH_MS,
	watchesRevisions,
	type RealtimeCredential,
	type RealtimeSocketAttachment,
} from "@/lib/realtime/hub-utils";
import type { HubSubscription, HubSubscriptionHandlers } from "@/lib/realtime/subscribe";
import type { RevisionPing, RevisionNotification } from "@/lib/realtime/types";
import { createOccasionalWarning } from "./live-connections";

const warnAboutLiveConnection = createOccasionalWarning();

/** What the registry needs of a socket: a `ws` WebSocket, or the server end of an in-process subscription. */
interface RealtimeSocket {
	send(data: string): void;
	close(code?: number, reason?: string): void;
	on(event: "message", listener: (data: { toString(): string }) => void): unknown;
	on(event: "close", listener: () => void): unknown;
	on(event: "error", listener: (error: Error) => void): unknown;
}

function closeQuietly(socket: RealtimeSocket, code: number, reason: string): void {
	try {
		socket.close(code, reason);
	} catch {
		// Already gone.
	}
}

/**
 * The server end of a subscription made in this process (a JMAP event stream): what the registry sends goes to the
 * stream's handlers, and the stream's pings come back as messages, like a WebSocket's.
 */
class InProcessSocket implements RealtimeSocket {
	private readonly messageListeners: ((data: { toString(): string }) => void)[] = [];
	private readonly closeListeners: (() => void)[] = [];
	private closed = false;

	constructor(private readonly handlers: HubSubscriptionHandlers) {}

	send(data: string) {
		if (!this.closed) this.handlers.message(data);
	}

	close() {
		this.end(true);
	}

	on(
		event: "message" | "close" | "error",
		listener: ((data: { toString(): string }) => void) | (() => void) | ((error: Error) => void),
	) {
		if (event === "message") this.messageListeners.push(listener as (data: { toString(): string }) => void);
		// Nothing in this process reports an error on a subscription; it only ends.
		else if (event === "close") this.closeListeners.push(listener as () => void);
		return this;
	}

	/** The subscription's own end: what it sends, and its close (which does not call its own `closed`). */
	subscription(): HubSubscription {
		return {
			send: (text) => {
				if (!this.closed) for (const listener of this.messageListeners) listener(text);
			},
			close: () => this.end(false),
		};
	}

	private end(tellSubscriber: boolean) {
		if (this.closed) return;
		this.closed = true;
		for (const listener of this.closeListeners) listener();
		if (tellSubscriber) this.handlers.closed();
	}
}

/**
 * Per-user WebSocket fan-out, standing in for the RealtimeHub Durable
 * Object. The HTTP server hands accepted sockets to `attach`; the
 * `REALTIME.getByName(userId).fetch("/notify")` calls the app already makes
 * land in `notify`, and a JMAP event stream subscribes in process through the
 * stub's `subscribe`. While an app or a stream is connected, a timer per user
 * does the hub's watch (`REALTIME_WATCH_MS`).
 */
export class RealtimeHubRegistry {
	private readonly sockets = new Map<string, Set<RealtimeSocket>>();
	private readonly attachments = new WeakMap<RealtimeSocket, RealtimeSocketAttachment>();
	private readonly watches = new Map<string, { timer: ReturnType<typeof setInterval>; revision: string | null }>();
	private env: CloudflareEnv | null = null;

	bindEnv(env: CloudflareEnv) {
		this.env = env;
	}

	attach(userId: string, socket: RealtimeSocket, credential: RealtimeCredential) {
		const attachment = { userId, ...credential };
		this.attachments.set(socket, attachment);
		const set = this.sockets.get(userId) ?? new Set();
		set.add(socket);
		this.sockets.set(userId, set);
		socket.on("message", (data) => {
			const message = data.toString();
			if (message === "ping") {
				socket.send("pong");
				return;
			}
			void (async () => {
				let ping: RevisionPing;
				try {
					ping = JSON.parse(message) as RevisionPing;
				} catch {
					return;
				}
				if (ping.type !== "ping" || !this.env) return;
				if ((await this.liveSockets(userId, [socket])).length === 0) return;
				const revision = await getUserMailRevision(this.env, userId);
				const notification: RevisionNotification = {
					type: "revision",
					revision,
					changed: ping.revision !== null && ping.revision !== revision,
				};
				socket.send(JSON.stringify(notification));
			})().catch(() => socket.close(1011, "Revision lookup failed"));
		});
		// An unreadable or too large message: `ws` closes this connection itself, and the others go on.
		socket.on("error", (error) => warnAboutLiveConnection("realtime.connection_failed", error));
		socket.on("close", () => {
			set.delete(socket);
			if (set.size === 0) this.sockets.delete(userId);
		});
		if (watchesRevisions(attachment)) this.startWatch(userId);
	}

	/** Closes the sockets whose credential ended or whose account was disabled or deleted, and returns the others. */
	private async liveSockets(userId: string, sockets: RealtimeSocket[]): Promise<RealtimeSocket[]> {
		if (sockets.length === 0 || !this.env) return [];
		const credentials = sockets.map((socket) => this.attachments.get(socket)).filter((value) => !!value);
		const live = await liveCredentials(this.env, userId, credentials);
		const split = partitionBySession(
			sockets,
			(socket) => {
				const attachment = this.attachments.get(socket);
				return attachment ? credentialId(attachment) : null;
			},
			live,
		);
		// One close that throws (a subscriber whose stream already failed) must not keep the others open.
		for (const socket of split.ended) closeQuietly(socket, 1008, "Session ended");
		return split.live;
	}

	private send(sockets: RealtimeSocket[], payload: { type: string; moduleId?: string }, message: string) {
		for (const socket of sockets) {
			const attachment = this.attachments.get(socket);
			if (!attachment || !deliversTo(payload, attachment)) continue;
			try {
				socket.send(message);
			} catch {
				closeQuietly(socket, 1011, "Delivery failed");
			}
		}
	}

	async notify(userId: string, payload: { type: string; moduleId?: string }) {
		this.send(await this.liveSockets(userId, [...(this.sockets.get(userId) ?? [])]), payload, JSON.stringify(payload));
	}

	private startWatch(userId: string) {
		if (this.watches.has(userId)) return;
		const watch = {
			timer: setInterval(() => void this.watch(userId).catch(() => undefined), REALTIME_WATCH_MS),
			revision: null as string | null,
		};
		watch.timer.unref?.();
		this.watches.set(userId, watch);
		if (this.env)
			void getUserMailRevision(this.env, userId).then(
				(revision) => {
					if (watch.revision === null) watch.revision = revision;
				},
				() => undefined,
			);
	}

	/** One look of the watch: the hub's `alarm`. */
	async watch(userId: string) {
		const watch = this.watches.get(userId);
		if (!watch || !this.env) return;
		const live = await this.liveSockets(userId, [...(this.sockets.get(userId) ?? [])]);
		if (!live.some((socket) => watchesRevisions(this.attachments.get(socket) ?? { kind: "session" }))) {
			clearInterval(watch.timer);
			this.watches.delete(userId);
			return;
		}
		const revision = await getUserMailRevision(this.env, userId);
		const last = watch.revision;
		watch.revision = revision;
		if (last === null || last === revision) return;
		const notification: RevisionNotification = { type: "revision", revision, changed: true };
		this.send(live, notification, JSON.stringify(notification));
	}

	/** Stops every watch, for shutdown and tests. */
	stop() {
		for (const watch of this.watches.values()) clearInterval(watch.timer);
		this.watches.clear();
	}

	connections() {
		let total = 0;
		for (const set of this.sockets.values()) total += set.size;
		return total;
	}

	/** The `DurableObjectNamespace` surface the app uses: `getByName(id).fetch(...)`, plus `subscribe` in process. */
	namespace(): DurableObjectNamespace {
		const stub = (userId: string) => ({
			fetch: async (input: RequestInfo | URL, init?: RequestInit) => {
				const request = input instanceof Request ? input : new Request(input, init);
				const url = new URL(request.url);
				if (url.pathname === "/notify" && request.method === "POST") {
					await this.notify(userId, await request.json());
					return new Response(null, { status: 204 });
				}
				return new Response("Not found", { status: 404 });
			},
			subscribe: (credential: RealtimeCredential, handlers: HubSubscriptionHandlers): HubSubscription => {
				const socket = new InProcessSocket(handlers);
				this.attach(userId, socket, credential);
				return socket.subscription();
			},
		});
		return {
			getByName: (name: string) => stub(name),
			idFromName: (name: string) => ({ toString: () => name, name }),
			get: (id: { toString(): string }) => stub(id.toString()),
		} as unknown as DurableObjectNamespace;
	}
}
