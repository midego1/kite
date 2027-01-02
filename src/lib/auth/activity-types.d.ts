export type AuthActivityAction =
	| "auth.login"
	| "auth.logout"
	| "auth.mfa_verified"
	| "auth.password_reset"
	| "auth.passkey_verified"
	| "auth.passkey_added"
	| "auth.passkey_removed"
	| "auth.mfa_reset"
	| "auth.app_signed_in"
	| "auth.app_signed_out";

export type AuthActivityMetadata = {
	ipAddress: string;
	city: string | null;
	country: string | null;
	device: string;
	platform: string;
	userAgent: string;
};

/** An audit row's metadata as Admin → Activity reads it. */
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
	/** A domain switched on or off. */
	hostname?: string;
	/** Saved AI provider changes: the provider's name and, for a switch, the one used before. */
	name?: string;
	previous?: string | null;
	/** An edited provider got a new API key (never the key itself). */
	keyReplaced?: boolean;
	/** One-click unsubscribe: how the request ended and the sender's HTTP status (never the link). */
	outcome?: string;
	status?: number;
	/** A provider's notice of mail that was refused after a restore. */
	provider?: string;
	/** App sign-ins: the app's name and, for a sign-out, why (`AppSignOutReason`). */
	appName?: string;
	reason?: string;
	/** Drive files that stayed in their store: how many, which store, and whether the daily clean-up let go of them. */
	files?: number;
	storeId?: string;
	cleanUp?: boolean;
};

export type ActivityIcon = "module" | "unsubscribe" | "signIn" | "signOut";

/** What `/api/activity` adds to each row (`describeActivity` in `activity-rows.ts`). */
export type ActivityText = {
	label: string;
	/** One plain sentence, or null for a sign-in row, which shows its place instead. */
	summary: string | null;
	icon: ActivityIcon;
	/** Rows about something other than a sign-in have no device, place or IP address to show. */
	deviceless: boolean;
	/** Who did it, where no user did. */
	actorEmail?: string;
};
