import { SVIX_TOLERANCE_SECONDS } from "@/lib/email/svix";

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
	/** It was proven to be the provider's before it was held. Set by Kite, never read from a request. */
	proven?: boolean;
	/** The place it takes while it is held unproven (`held-notices.ts`). */
	place?: string;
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

/** What Resend's webhook is told without receiving through Resend. */
export const RESEND_NOT_SET_UP: NoticeAnswer = {
	status: 503,
	body: { error: "Resend receiving is not set up" },
	notSetUp: true,
};

/** A notice that the settings of the restored data do not know, so it says nothing about lost mail. */
export class NoticeRefusedError extends Error {}

/** The audit row of a held notice that was not accepted after a restore. */
export const NOTICE_REFUSED_ACTION = "email.provider_notice_refused";

/** The JSON object in `text`, or null for anything else. */
export function parseObject(text: string): Record<string, unknown> | null {
	try {
		const value: unknown = JSON.parse(text);
		return typeof value === "object" && value !== null && !Array.isArray(value)
			? (value as Record<string, unknown>)
			: null;
	} catch {
		return null;
	}
}

/** Whether it is Resend's event about a mail it received. */
export function isReceivedEvent(event: Record<string, unknown> | null): boolean {
	const data = event?.data as { email_id?: unknown; id?: unknown } | null | undefined;
	return event?.type === "email.received" && typeof (data?.email_id ?? data?.id) === "string";
}

type SvixHeaders = Extract<ProviderNotice, { provider: "resend" }>["signature"];

/** Whether the headers have the form of a signature; that says nothing about who made it. */
export function isSvixSignature({ id, signature }: SvixHeaders): boolean {
	return !!id && !!signature && signature.split(" ").some((entry) => /^v1,[A-Za-z0-9+/]{43}=$/.test(entry));
}

/** Whether a notice came in while its signature is good (`verifySvixSignature`). */
export function isFreshNotice(timestamp: string | null, cameInAt: number): boolean {
	return !!timestamp && Math.abs(cameInAt / 1000 - Number(timestamp)) <= SVIX_TOLERANCE_SECONDS;
}
