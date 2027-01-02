import type { CfApiError, CfAuth, CfEmailRoutingRule } from "@/lib/cloudflare-api.types";
import { isNodeRuntime } from "@/lib/runtime";

export function getCloudflareAuth(env: CloudflareEnv): CfAuth {
	const token = env.CF_TOKEN?.trim();
	const key = env.CF_API_KEY?.trim();
	const email = env.CF_EMAIL?.trim();

	if (key && email) {
		return { kind: "global-key", email, key };
	}

	if (token) {
		return { kind: "token", token };
	}

	if (key && !email) {
		throw new Error("CF_EMAIL is required when using CF_API_KEY");
	}

	throw new Error("CF_TOKEN or CF_API_KEY is not configured");
}

export function getCloudflareAuthHeaders(auth: CfAuth): HeadersInit {
	if (auth.kind === "global-key") {
		return {
			"X-Auth-Email": auth.email,
			"X-Auth-Key": auth.key,
		};
	}

	return {
		Authorization: `Bearer ${auth.token}`,
	};
}

export function formatCloudflareError(path: string, status: number, statusText: string, errors: CfApiError[]) {
	const details = errors
		.map((error) => {
			const code = error.code ? `code ${error.code}: ` : "";
			return `${code}${error.message}`;
		})
		.join("; ");
	const message = details || statusText || "Cloudflare API request failed";

	return `Cloudflare API ${status} on ${path}: ${message}`;
}

export function getCloudflareAuthHint(errors: CfApiError[], path = "") {
	// Cloudflare answers a sending-subdomain create with 401/2036 when the hostname
	// has another service's MX records, so a valid token is not the likely cause.
	if (path.includes("/email/sending/") && errors.some((error) => error.code === 2036)) {
		return " If the token has Email Sending permissions, check the domain for MX records pointing at another mail service; Cloudflare refuses sending setup until they are removed.";
	}
	const hasAuthError = errors.some(
		(error) =>
			error.code === 10000 || error.code === 9109 || /auth/i.test(error.message) || /token/i.test(error.message),
	);
	if (!hasAuthError) return "";

	return ' Verify CF_TOKEN with `curl https://api.cloudflare.com/client/v4/accounts/<account-id>/tokens/verify -H "Authorization: Bearer <token>"` for an Account API token, or `/client/v4/user/tokens/verify` for a user token. Use the token secret value without `Bearer`, or use CF_API_KEY plus CF_EMAIL for a Global API Key.';
}

export function getEmailWorkerName(): string {
	return "kite";
}

/**
 * Worker names earlier releases deployed under. Email Routing rules that still
 * point at one of them belong to this install and are moved to the current
 * Worker instead of being duplicated.
 */
export const LEGACY_EMAIL_WORKER_NAMES: readonly string[] = ["mailflare"];

/**
 * The Workers that hand mail to this Kite; null for any, on Node, where the relay has a name Kite does not know. An
 * earlier name counts only with `earlier`: on a domain that is new here, such a Worker can be another install.
 */
export function kiteWorkerNames(
	env: Pick<CloudflareEnv, "KITE_RUNTIME"> | undefined,
	options: { earlier?: boolean } = {},
): readonly string[] | null {
	if (isNodeRuntime(env)) return null;
	return options.earlier ? [getEmailWorkerName(), ...LEGACY_EMAIL_WORKER_NAMES] : [getEmailWorkerName()];
}

/** Whether a rule takes its mail somewhere without giving it to one of `workers` (null: any Worker is Kite's). */
export function goesElsewhere(rule: CfEmailRoutingRule, workers: readonly string[] | null): boolean {
	if (!rule.enabled || !rule.actions?.length) return false;
	return !rule.actions.some(
		({ type, value }) =>
			type === "worker" && (workers === null || !value?.length || value.some((name) => workers.includes(name))),
	);
}

/** Rule names Kite generates end in "to <worker>"; others are the user's own and stay as they are. */
export function renameRouteForWorker(
	name: string | undefined,
	workerName: string,
	legacyNames: readonly string[],
): string | undefined {
	const legacy = legacyNames.find((candidate) => name?.endsWith(` to ${candidate}`));
	return name && legacy ? `${name.slice(0, -legacy.length)}${workerName}` : name;
}
