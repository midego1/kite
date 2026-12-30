/**
 * What a provider's webhook sent about a mail it holds, as it came in: the checks need the settings, so nothing in it is
 * proven yet. It goes on the inbound queue when they cannot be read because the database is restored.
 */
export type ProviderNotice = {
	kind: "inbound.provider_notice";
	body: string;
	/** When it came in (epoch ms): what its signature's time is compared with, however long it is held. */
	cameInAt: number;
	/** As on `InboundQueueMessage`. */
	waitingSince?: number;
	heldSince?: number;
} & (
	| { provider: "ses"; token: string }
	| { provider: "resend"; signature: { id: string | null; timestamp: string | null; signature: string | null } }
);

export function isProviderNotice(payload: unknown): payload is ProviderNotice {
	return (
		typeof payload === "object" &&
		payload !== null &&
		(payload as { kind?: unknown }).kind === "inbound.provider_notice"
	);
}

/** What the webhook answers. `notSetUp`: this install has no receiving through that provider. */
export type NoticeAnswer = { status: number; body: Record<string, unknown>; notSetUp?: boolean };
