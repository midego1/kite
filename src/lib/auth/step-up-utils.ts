/**
 * Step-up proof: before a sensitive change (a new API key, a new recovery or forwarding address, a passkey, two-step
 * sign-in, a password change on a two-step account) the signed-in person proves again that they are the account holder,
 * with the password, an authenticator code or a passkey. The proof is good for this session for `STEP_UP_WINDOW_MS`
 * (adapted from Mailflare 9ab817bc, GHSA-8xf8-rgr9-gjmv). Pure and client-safe: the server side is `step-up.ts`, the
 * dialog `src/components/step-up/`.
 */

export const STEP_UP_COOKIE = "kite_step_up";
export const STEP_UP_WINDOW_MS = 10 * 60 * 1000;
/** The audit row a proof is kept in. */
export const STEP_UP_ACTION = "auth.step_up";
/** What a route answers (403) when it needs a fresh proof first; `authFetch` opens the dialog on it. */
export const STEP_UP_REQUIRED = "STEP_UP_REQUIRED";

export type StepUpMethod = "password" | "totp" | "passkey";

export type StepUpChallenge = {
	/** The ways this account can prove itself here, in the order the dialog offers them. */
	methods: StepUpMethod[];
	/** Only a second factor counts (a password change on an account with two-step sign-in). */
	secondFactor: boolean;
};

export type StepUpRequiredBody = { error: string; code: typeof STEP_UP_REQUIRED; stepUp: StepUpChallenge };

const SECOND_FACTORS: readonly StepUpMethod[] = ["totp", "passkey"];

function isSecondFactor(method: StepUpMethod): boolean {
	return SECOND_FACTORS.includes(method);
}

export function stepUpChallenge(
	account: { totpEnabled: boolean; hasPasskeys: boolean },
	secondFactor: boolean,
): StepUpChallenge {
	const methods: StepUpMethod[] = [];
	if (!secondFactor) methods.push("password");
	if (account.totpEnabled) methods.push("totp");
	if (account.hasPasskeys) methods.push("passkey");
	return { methods, secondFactor };
}

/** Whether a proof made with `method` satisfies a route that asks for `secondFactor`. */
export function proofSatisfies(method: StepUpMethod, secondFactor: boolean): boolean {
	return !secondFactor || isSecondFactor(method);
}

export function isStepUpMethod(value: unknown): value is StepUpMethod {
	return value === "password" || value === "totp" || value === "passkey";
}

/** The cookie holds `<audit row id>.<secret>`; only the secret's SHA-256 is stored. */
export function parseStepUpCookie(value: string | undefined | null): { id: string; secret: string } | null {
	if (!value) return null;
	const match = /^(aud_[A-Za-z0-9_-]{10,40})\.([A-Za-z0-9_-]{20,80})$/.exec(value);
	return match ? { id: match[1], secret: match[2] } : null;
}

/** Whether a proof created at `createdAt` is still fresh at `now`. A proof dated in the future is not. */
export function stepUpIsFresh(createdAt: Date, now: number): boolean {
	const age = now - createdAt.getTime();
	return age >= -60_000 && age < STEP_UP_WINDOW_MS;
}

/**
 * A recovery or forwarding address sends the account's reset links or its mail somewhere else, so setting a new one
 * needs a proof; clearing one or saving it unchanged does not.
 */
export function addressChangeNeedsProof(current: string | null, next: string | null | undefined): boolean {
	if (!next) return false;
	return next.trim().toLowerCase() !== (current ?? "").trim().toLowerCase();
}

/**
 * Whether a recovery address is really changing (set, replaced or cleared, ignoring case and spaces). A reset link
 * mailed to the old address must not outlive the change, so the profile route deletes the unused ones when it does.
 */
export function addressChanged(current: string | null, next: string | null | undefined): boolean {
	return (next ?? "").trim().toLowerCase() !== (current ?? "").trim().toLowerCase();
}

export function isStepUpRequired(body: unknown): body is StepUpRequiredBody {
	if (!body || typeof body !== "object") return false;
	const value = body as { code?: unknown; stepUp?: { methods?: unknown; secondFactor?: unknown } };
	return (
		value.code === STEP_UP_REQUIRED &&
		!!value.stepUp &&
		Array.isArray(value.stepUp.methods) &&
		value.stepUp.methods.every(isStepUpMethod) &&
		typeof value.stepUp.secondFactor === "boolean"
	);
}

export type RevokedAccess = {
	sessions: number;
	apiKeys: number;
	apps: number;
	calendarLinks: number;
};

function plural(count: number, one: string, many: string): string {
	return `${count} ${count === 1 ? one : many}`;
}

/** One line for the person who changed their password or two-step sign-in: what stopped working. */
export function revokedAccessText(revoked: RevokedAccess): string {
	const parts = [
		revoked.apiKeys ? plural(revoked.apiKeys, "API key", "API keys") : null,
		revoked.apps ? plural(revoked.apps, "connected app", "connected apps") : null,
		revoked.calendarLinks ? plural(revoked.calendarLinks, "calendar link", "calendar links") : null,
	].filter((part): part is string => part !== null);
	const removed = parts.length > 1 ? `${parts.slice(0, -1).join(", ")} and ${parts.at(-1)}` : parts[0];
	const sessions = revoked.sessions
		? `Signed out ${plural(revoked.sessions, "other session", "other sessions")}`
		: null;
	if (sessions && removed) return `${sessions} and removed ${removed}.`;
	if (sessions) return `${sessions}.`;
	if (removed) return `Removed ${removed}.`;
	return "No other sessions or keys were active.";
}

export function countRevokedKeys(rows: readonly { kind: string }[]): Omit<RevokedAccess, "sessions"> {
	let apiKeys = 0;
	let apps = 0;
	let calendarLinks = 0;
	for (const row of rows) {
		if (row.kind === "oauth") apps += 1;
		else if (row.kind === "calendar_feed") calendarLinks += 1;
		else apiKeys += 1;
	}
	return { apiKeys, apps, calendarLinks };
}
