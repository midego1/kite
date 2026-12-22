"use client";

import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback } from "react";
import { AUTH_ME_QUERY_KEY, AUTH_ME_STALE_TIME_MS, fetchAuthMe, localAuthMe } from "@/lib/auth/me-client";
import { authMeRetryDelay, authMeTimeoutMs, shouldRetryAuthMe } from "@/lib/auth/me-client-utils";

/**
 * The shared `/api/auth/me` query. Every component that needs the signed-in
 * account reads this one cache entry instead of issuing its own request.
 */
export function useAuthMe(enabled = true) {
	const queryClient = useQueryClient();
	return useQuery({
		queryKey: AUTH_ME_QUERY_KEY,
		// A retry gets a shorter timeout than the first attempt; the count resets with every new fetch.
		queryFn: () => {
			const ask = () =>
				fetchAuthMe(authMeTimeoutMs(queryClient.getQueryState(AUTH_ME_QUERY_KEY)?.fetchFailureCount ?? 0));
			// With mail kept in this browser, the session of the last visit starts the page and the server is asked
			// right after: its answer replaces this one, and no session there sends the page to sign-in.
			const local = localAuthMe();
			if (!local) return ask();
			return local.then((session) => {
				if (!session) return ask();
				setTimeout(() => void queryClient.refetchQueries({ queryKey: AUTH_ME_QUERY_KEY }), 0);
				return session;
			});
		},
		staleTime: AUTH_ME_STALE_TIME_MS,
		// A slow or failing first check (a cold isolate right after a deploy) is retried before AuthGuard shows its
		// error state: a timeout once, other failures twice (me-client-utils.ts).
		retry: shouldRetryAuthMe,
		retryDelay: authMeRetryDelay,
		// Offline, React Query would pause the first attempt and leave the guard pending; fail instead, so the
		// error state shows and AuthGuard tries again when the browser is back online.
		networkMode: "always",
		// The guard renders children after a failed check once the user continues. Their observers must not
		// restart the query and put the guard back into its pending state.
		retryOnMount: false,
		enabled,
	});
}

/** Refetches the shared session after a change to the signed-in account. */
export function useInvalidateAuthMe() {
	const queryClient = useQueryClient();
	return useCallback(() => queryClient.invalidateQueries({ queryKey: AUTH_ME_QUERY_KEY }), [queryClient]);
}
