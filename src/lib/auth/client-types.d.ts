export type AuthFetchOptions = RequestInit & {
	redirectOnUnauthorized?: boolean;
	/**
	 * Default true: when the route answers that it needs a fresh proof (`STEP_UP_REQUIRED`), open the confirmation
	 * dialog and send the request once more after the person confirmed it is them.
	 */
	stepUp?: boolean;
	/** For the session check and the switch itself, which are about whoever the cookie names, not this tab's account. */
	anyAccount?: boolean;
	/**
	 * A write asked for while another account is signed in is refused (409); with this it waits, as a read does, until
	 * this tab's account is back.
	 */
	waitForAccount?: boolean;
};

export type AuthSessionResponse = {
	ok?: boolean;
	userId?: string;
	redirect?: string;
	error?: string;
};

export type AuthSessionChangedDetail = {
	authenticated: boolean;
	/** The page on screen is another account's (its mail, its open message): everything on it is drawn anew. */
	startOver?: boolean;
};
