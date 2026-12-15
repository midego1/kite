export type ActivityMetadata = {
	ipAddress?: string;
	city?: string | null;
	country?: string | null;
	device?: string;
	platform?: string;
	userAgent?: string;
	/** Module changes: the module, whether it is on or allowed, and the user a per-user change names. */
	moduleId?: string;
	allowed?: boolean;
	ref?: { kind: string; id: string };
	/** Saved AI provider changes: the provider's name and, for a switch, the one used before. */
	name?: string;
	previous?: string | null;
	/** An edited provider got a new API key (never the key itself). */
	keyReplaced?: boolean;
	/** One-click unsubscribe: how the request ended and the sender's HTTP status (never the link). */
	outcome?: string;
	status?: number;
	/** App sign-ins: the app's name and, for a sign-out, why (`AppSignOutReason`). */
	appName?: string;
	reason?: string;
};

export type ActivityLog = {
	id: string;
	action: "auth.login" | "auth.logout" | string;
	metadata: string | null;
	createdAt: string;
	actorEmail: string | null;
	targetEmail?: string | null;
};
