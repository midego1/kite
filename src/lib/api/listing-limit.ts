/**
 * Whether one more read of a list at an outside service fits the login limiter's budget under `key`. Reading a list
 * changes nothing, so a limiter that errors lets the request through, and `onError` says so in the log.
 */
export async function allowListing(
	env: CloudflareEnv,
	key: string,
	onError: (error: unknown) => void,
): Promise<boolean> {
	if (!env.LOGIN_RATE_LIMIT) return true;
	try {
		return (await env.LOGIN_RATE_LIMIT.limit({ key })).success;
	} catch (error) {
		onError(error);
		return true;
	}
}
