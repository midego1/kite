/** Audit actions of app sign-ins (docs/app-sign-in.md), listed on Admin → Activity. Client-safe. */
export const APP_SIGNED_IN_ACTION = "auth.app_signed_in";
export const APP_SIGNED_OUT_ACTION = "auth.app_signed_out";

/**
 * Why an app sign-in ended: Settings → Apps and devices, the app's own revocation (RFC 7009), a code or refresh token
 * presented again (RFC 9700: taken as theft), the same app signing in again, or the oldest past the per-user limit.
 */
export type AppSignOutReason = "settings" | "app" | "code_reused" | "refresh_reused" | "replaced" | "limit";

/** The reason in plain words, for Admin → Activity. */
export const APP_SIGN_OUT_REASONS: Record<AppSignOutReason, string> = {
	settings: "signed out in Settings",
	app: "signed out by the app",
	code_reused: "signed out: its sign-in code was used twice",
	refresh_reused: "signed out: an old refresh token was used again",
	replaced: "replaced by a new sign-in of the same app",
	limit: "signed out: too many signed-in apps",
};
