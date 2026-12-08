export type AuthFetchOptions = RequestInit & {
	redirectOnUnauthorized?: boolean;
	/**
	 * Default true: when the route answers that it needs a fresh proof (`STEP_UP_REQUIRED`), open the confirmation
	 * dialog and send the request once more after the person confirmed it is them.
	 */
	stepUp?: boolean;
};

export type AuthSessionResponse = {
	ok?: boolean;
	userId?: string;
	redirect?: string;
	error?: string;
};

export type AuthSessionChangedDetail = {
	authenticated: boolean;
};
