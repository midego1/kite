import { cookies } from "next/headers";
import { EXPECTED_USER_HEADER } from "@/lib/auth/client-utils";
import { SESSION_COOKIE, getUserFromSession } from "@/lib/auth/session";

function getBearerToken(request?: Request): string | undefined {
	const authorization = request?.headers.get("Authorization");
	if (!authorization?.startsWith("Bearer ")) return undefined;
	const token = authorization.slice(7).trim();
	return token || undefined;
}

/**
 * The signed-in user, or null. Null too when the page that sent `request` shows another account than the session
 * cookie's (`EXPECTED_USER_HEADER`): another tab switched, and nothing may be read or changed as the wrong user.
 */
export async function getCurrentUser(env: CloudflareEnv, request?: Request) {
	const bearerToken = getBearerToken(request);
	if (bearerToken) {
		const user = await getUserFromSession(env, bearerToken);
		return user?.disabled ? null : user;
	}

	const jar = await cookies();
	const token = jar.get(SESSION_COOKIE)?.value;
	const user = await getUserFromSession(env, token);
	const expected = request?.headers.get(EXPECTED_USER_HEADER);
	if (user && expected && expected !== user.id) return null;
	return user?.disabled ? null : user;
}
