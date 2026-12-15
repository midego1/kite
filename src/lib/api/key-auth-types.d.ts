import type { users } from "@/db/schema";
import type { AppOAuthScope } from "@/lib/mcp/oauth/utils";

export type ApiAuthResult = {
	userId: string;
	email: string;
	scopes: string[];
	mailboxIds: string[] | null;
	user: typeof users.$inferSelect;
	/**
	 * Set when the caller is a native app signed in with OAuth (`authenticateAppToken`): its grant and the app scopes
	 * it holds. Absent for API keys and app passwords, which keep their own scope rules.
	 */
	app?: { keyId: string; scopes: AppOAuthScope[] };
};
