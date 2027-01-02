/**
 * What became of a sign-out: `switched` when another account signed in in this browser took over, `signed-in` when the
 * server did not answer it and still knows the session, `unconfirmed` when only this browser knows of it.
 */
export type SignOutResult = "signed-out" | "switched" | "signed-in" | "unconfirmed";
