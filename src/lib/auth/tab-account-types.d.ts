/**
 * `same`: this tab's account is signed in. Otherwise it no longer is, and the tab is `held` (unfinished work), `waiting`
 * (a write is on its way), `leaving` (the page is being loaded again) or `stuck` (it reloaded too often just now).
 */
export type TabAccountState = "same" | "held" | "waiting" | "leaving" | "stuck";
