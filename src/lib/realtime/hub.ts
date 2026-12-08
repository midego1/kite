import { DurableObject } from "cloudflare:workers";
import { getUserMailRevision } from "./revision";
import { liveSessionKeys, partitionBySession } from "./sessions";
import type { RealtimePayload, RevisionPing, RevisionNotification } from "./types";

/** Several devices of one user checking within this window share a single D1 read. */
const REVISION_CACHE_MS = 5_000;

type SocketAttachment = { userId?: string; sessionKey?: string } | null;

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

			const pair = new WebSocketPair();
			const client = pair[0];
			const server = pair[1];
			const userId = request.headers.get("X-Kite-Realtime-User");
			const sessionKey = request.headers.get("X-Kite-Realtime-Session");
			if (!userId || !sessionKey) return new Response("Unauthorized", { status: 401 });
			this.ctx.acceptWebSocket(server);
			server.serializeAttachment({ userId, sessionKey });

			return new Response(null, { status: 101, webSocket: client });
		}

		if (url.pathname === "/notify" && request.method === "POST") {
			const payload = (await request.json()) as RealtimePayload;
			const message = JSON.stringify(payload);
			this.cachedRevision = null;

			for (const socket of await this.liveSockets(this.ctx.getWebSockets())) {
				try {
					socket.send(message);
				} catch {
					socket.close(1011, "Delivery failed");
				}
			}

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
		const attachment = socket.deserializeAttachment() as SocketAttachment;
		if (!attachment?.userId) return;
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

	/** Closes the sockets whose session ended or whose account was disabled or deleted, and returns the others. */
	private async liveSockets(sockets: WebSocket[]): Promise<WebSocket[]> {
		if (sockets.length === 0) return [];
		const keyOf = (socket: WebSocket) => (socket.deserializeAttachment() as SocketAttachment)?.sessionKey;
		// One hub serves one user.
		const userId = sockets.map((socket) => (socket.deserializeAttachment() as SocketAttachment)?.userId).find(Boolean);
		const live = userId ? await liveSessionKeys(this.env, userId) : new Set<string>();
		const split = partitionBySession(sockets, keyOf, live);
		for (const socket of split.ended) socket.close(1008, "Session ended");
		return split.live;
	}
}
