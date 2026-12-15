import { setRealtimeHeaders, type RealtimeCredential } from "./hub-utils";

export interface HubSubscription {
	/** Sends text to the hub, as a socket would (`{"type":"ping","revision":…}`). */
	send(text: string): void;
	/** Leaves the hub; the subscriber's `closed` is not called for its own close. */
	close(): void;
}

export interface HubSubscriptionHandlers {
	message(text: string): void;
	/** The hub closed the subscription: its credential ended, or the hub went away. */
	closed(): void;
}

/** The Node stand-in's stub subscribes in process (`server/runtime/realtime.ts`). */
type InProcessStub = {
	subscribe?: (credential: RealtimeCredential, handlers: HubSubscriptionHandlers) => HubSubscription;
};

/**
 * A server-side subscription to `userId`'s realtime hub under `credential`, which the hub checks like any socket's: it
 * closes the subscription once the credential ends, and pushes what the credential may receive (new mail, and
 * `revision` when the mail changed). On Workers this is a WebSocket to the Durable Object; on Node, an in-process
 * socket of the registry. Null when there is no hub to reach (the dev proxy has no Durable Objects, unit tests may
 * leave it out), so the caller falls back to reading the database itself.
 */
export async function subscribeToHub(
	env: Pick<CloudflareEnv, "REALTIME">,
	userId: string,
	credential: RealtimeCredential,
	handlers: HubSubscriptionHandlers,
): Promise<HubSubscription | null> {
	if (!env.REALTIME) return null;
	try {
		const stub = env.REALTIME.getByName(userId) as unknown as DurableObjectStub & InProcessStub;
		if (typeof stub.subscribe === "function") return stub.subscribe(credential, handlers);
		const headers = new Headers({ Upgrade: "websocket" });
		setRealtimeHeaders(headers, userId, credential);
		const response = await stub.fetch("https://kite-realtime/connect", { headers });
		const socket = response.webSocket;
		if (!socket) return null;
		socket.accept();
		let closed = false;
		const finish = () => {
			if (closed) return;
			closed = true;
			handlers.closed();
		};
		socket.addEventListener("message", (event) => {
			if (typeof event.data === "string") handlers.message(event.data);
		});
		socket.addEventListener("close", finish);
		socket.addEventListener("error", finish);
		return {
			send: (text) => {
				if (!closed) socket.send(text);
			},
			close: () => {
				if (closed) return;
				closed = true;
				try {
					socket.close(1000, "Stream ended");
				} catch {
					// Already gone.
				}
			},
		};
	} catch {
		return null;
	}
}
