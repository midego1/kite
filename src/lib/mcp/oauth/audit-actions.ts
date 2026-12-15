/** Audit actions of app sign-ins (docs/app-sign-in.md), listed on Admin → Activity. Client-safe. */
export const APP_SIGNED_IN_ACTION = "auth.app_signed_in";
export const APP_SIGNED_OUT_ACTION = "auth.app_signed_out";

/**
 * Why an app sign-in ended: Settings → Apps and devices, the app's own revocation (RFC 7009), a code or refresh token
 * presented again (RFC 9700: taken as theft), the same app signing in again, the oldest past the per-user limit, or
 * not used for 30 days (its refresh token expired; the daily clean-up). A password change, a two-step change or an
 * admin reset also ends app sign-ins, with every other credential in one batch, and writes no row per app.
 */
export type AppSignOutReason = "settings" | "app" | "code_reused" | "refresh_reused" | "replaced" | "limit" | "expired";

/** The reason in plain words, for Admin → Activity. */
export const APP_SIGN_OUT_REASONS: Record<AppSignOutReason, string> = {
	settings: "signed out in Settings",
	app: "signed out by the app",
	code_reused: "signed out: its sign-in code was used twice",
	refresh_reused: "signed out: an old refresh token was used again",
	replaced: "replaced by a new sign-in of the same app",
	limit: "signed out: too many signed-in apps",
	expired: "signed out: not used for 30 days",
};
