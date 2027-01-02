/**
 * `same`: this tab's account is signed in. Otherwise it no longer is, and the tab is `held` (unfinished work), `waiting`
 * (a write is on its way), `leaving` (the page is being loaded again), `slow` (that takes long, or was stopped) or
 * `stuck` (it reloaded too often just now).
 */
export type TabAccountState = "same" | "held" | "waiting" | "leaving" | "slow" | "stuck";

export type TabAccountView = {
	state: TabAccountState;
	/** Nobody is signed in, rather than another account. */
	signedOut: boolean;
	/** A message sent here is in its undo window and goes out by itself. */
	heldSend: boolean;
};
