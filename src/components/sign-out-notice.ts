import toast from "react-hot-toast";
import type { SignOutResult } from "@/lib/auth/logout-types";
import { t } from "@/lib/i18n/translator";

/** Says so when a sign-out did not work, or is not known to have. */
export function reportSignOut(result: SignOutResult): void {
	if (result === "signed-in") toast.error(t("The server did not answer, so you are still signed in. Try again."));
	if (result === "unconfirmed")
		toast.error(
			t("You are signed out on this page, but the server did not answer. This browser may still be signed in."),
			{ duration: 15_000 },
		);
}
