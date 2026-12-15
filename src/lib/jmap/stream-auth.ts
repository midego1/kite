import { authenticateAppToken, bearerAppToken } from "@/lib/api/app-token";
import { apiKeyStillGrants } from "@/lib/api/key-auth";
import type { ApiAuthResult } from "@/lib/api/key-auth-types";
import { jmapCallerMay } from "./app-scope-utils";

/**
 * How often a JMAP event stream checks its credential again, whatever its `ping`: often enough that a revoked key or
 * sign-in stops receiving state within about a minute, rarely enough that a stream costs little.
 */
export const STREAM_RECHECK_MS = 60_000;

/**
 * Whether the credential a JMAP event stream opened with still holds, checked without the bcrypt compare of a key
 * sign-in: an app token by its hashed-token lookup (`authenticateAppToken`, still `mail:read`), an API key or app
 * password by its row id (`apiKeyStillGrants`, still `jmap`). Each also requires the user not to be disabled.
 */
export function streamCredentialCheck(
	env: CloudflareEnv,
	request: Request,
	auth: ApiAuthResult,
): () => Promise<boolean> {
	if (auth.app) {
		const token = bearerAppToken(request);
		return async () => {
			const current = token ? await authenticateAppToken(env, request, token) : null;
			return !!current && current.userId === auth.userId && jmapCallerMay(current, "mail:read");
		};
	}
	const keyId = auth.keyId;
	return async () => !!keyId && (await apiKeyStillGrants(env, keyId, "jmap"));
}
