import { DurableObject } from "cloudflare:workers";
import { getUserMailRevision } from "./revision";
import { liveCredentials, partitionBySession } from "./sessions";
import {
	credentialId,
	deliversTo,
	parseRealtimeAttachment,
	readRealtimeHeaders,
	REALTIME_WATCH_MS,
	watchesRevisions,
} from "./hub-utils";
import type { RealtimePayload, RevisionPing, RevisionNotification } from "./types";

/** Several devices of one user checking within this window share a single D1 read. */
const REVISION_CACHE_MS = 5_000;
/** The revision the watch last saw, kept in storage so a hibernated hub still knows it. */
const WATCHED_REVISION = "watchedRevision";

const attachmentOf = (socket: WebSocket) => parseRealtimeAttachment(socket.deserializeAttachment());

/** Closes a socket that may already be gone: one failing close must not stop the others. */
function closeQuietly(socket: WebSocket, code: number, reason: string): void {
	try {
		socket.close(code, reason);
	} catch {
		// Already closed.
	}
}

export class RealtimeHub extends DurableObject<CloudflareEnv> {
	private cachedRevision: { value: string; at: number } | null = null;

	constructor(ctx: DurableObjectState, env: CloudflareEnv) {
		super(ctx, env);
		// Keep-alive pings are answered by the runtime without waking a hibernated object.
		this.ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong"));
	}

	private async getRevision(userId: string): Promise<string> {
		const cached = this.cachedRevision;
		if (cached && Date.now() - cached.at < REVISION_CACHE_MS) return cached.value;
		const value = await getUserMailRevision(this.env, userId);
		this.cachedRevision = { value, at: Date.now() };
		return value;
	}

	async fetch(request: Request): Promise<Response> {
		const url = new URL(request.url);

		if (url.pathname === "/connect") {
			if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket") {
				return new Response("Expected WebSocket upgrade", { status: 426 });
			}
			const attachment = readRealtimeHeaders(request.headers);
			if (!attachment) return new Response("Unauthorized", { status: 401 });

			const pair = new WebSocketPair();
			const client = pair[0];
			const server = pair[1];
			this.ctx.acceptWebSocket(server);
			server.serializeAttachment(attachment);
			if (watchesRevisions(attachment)) await this.startWatch(attachment.userId);

			return new Response(null, { status: 101, webSocket: client });
		}

		if (url.pathname === "/notify" && request.method === "POST") {
			const payload = (await request.json()) as RealtimePayload;
			const message = JSON.stringify(payload);
			this.cachedRevision = null;
			this.send(await this.liveSockets(this.ctx.getWebSockets()), payload, message);
			return new Response(null, { status: 204 });
		}

		return new Response("Not found", { status: 404 });
	}

	async webSocketMessage(socket: WebSocket, message: string | ArrayBuffer): Promise<void> {
		if (message === "ping") {
			socket.send("pong");
			return;
		}
		if (typeof message !== "string") return;
		let ping: RevisionPing;
		try {
			ping = JSON.parse(message) as RevisionPing;
		} catch {
			return;
		}
		if (ping.type !== "ping") return;
		const attachment = attachmentOf(socket);
		if (!attachment) return;
		try {
			if ((await this.liveSockets([socket])).length === 0) return;
			const revision = await this.getRevision(attachment.userId);
			const notification: RevisionNotification = {
				type: "revision",
				revision,
				changed: ping.revision !== null && ping.revision !== revision,
			};
			socket.send(JSON.stringify(notification));
		} catch {
			socket.close(1011, "Revision lookup failed");
		}
	}

	/**
	 * The watch (`REALTIME_WATCH_MS`), while an app or a JMAP stream is connected: closes the sockets whose credential
	 * ended, then pushes `revision` to the others when the user's mail changed since the last look. The next look is set
	 * whatever this one met: a failed database read is logged and the watch tries again in 15 s, since a thrown alarm is
	 * retried only a few times and nothing but a new connection would start the watch again.
	 */
	async alarm(): Promise<void> {
		let watching = true;
		try {
			watching = await this.watch();
		} catch (error) {
			console.warn("realtime.watch_failed", error instanceof Error ? error.message : error);
		} finally {
			if (watching) await this.ctx.storage.setAlarm(Date.now() + REALTIME_WATCH_MS);
		}
	}

	/** One look of the watch; false once no app or stream is left to watch for. */
	private async watch(): Promise<boolean> {
		const live = await this.liveSockets(this.ctx.getWebSockets());
		const watcher = live.map(attachmentOf).find((attachment) => attachment && watchesRevisions(attachment));
		if (!watcher) {
			await this.ctx.storage.delete(WATCHED_REVISION);
			return false;
		}
		const revision = await getUserMailRevision(this.env, watcher.userId);
		this.cachedRevision = { value: revision, at: Date.now() };
		const last = await this.ctx.storage.get<string>(WATCHED_REVISION);
		if (last !== revision) {
			await this.ctx.storage.put(WATCHED_REVISION, revision);
			const notification: RevisionNotification = { type: "revision", revision, changed: true };
			if (last !== undefined) this.send(live, notification, JSON.stringify(notification));
		}
		return true;
	}

	/** Starts the watch unless it runs, from the revision of now. */
	private async startWatch(userId: string): Promise<void> {
		if ((await this.ctx.storage.getAlarm()) !== null) return;
		await this.ctx.storage.put(WATCHED_REVISION, await getUserMailRevision(this.env, userId));
		await this.ctx.storage.setAlarm(Date.now() + REALTIME_WATCH_MS);
	}

	/** Sends `message` (`payload`, serialized) to each socket whose credential may receive it. */
	private send(sockets: WebSocket[], payload: Parameters<typeof deliversTo>[0], message: string): void {
		for (const socket of sockets) {
			const attachment = attachmentOf(socket);
			if (!attachment || !deliversTo(payload, attachment)) continue;
			try {
				socket.send(message);
			} catch {
				closeQuietly(socket, 1011, "Delivery failed");
			}
		}
	}

	/** Closes the sockets whose credential ended or whose account was disabled or deleted, and returns the others. */
	private async liveSockets(sockets: WebSocket[]): Promise<WebSocket[]> {
		if (sockets.length === 0) return [];
		const attachments = new Map(sockets.map((socket) => [socket, attachmentOf(socket)]));
		// One hub serves one user.
		const userId = [...attachments.values()].find(Boolean)?.userId;
		const credentials = [...attachments.values()].filter((attachment) => !!attachment);
		const live = userId ? await liveCredentials(this.env, userId, credentials) : new Set<string>();
		const keyOf = (socket: WebSocket) => {
			const attachment = attachments.get(socket);
			return attachment ? credentialId(attachment) : null;
		};
		const split = partitionBySession(sockets, keyOf, live);
		for (const socket of split.ended) closeQuietly(socket, 1008, "Session ended");
		return split.live;
	}
}
