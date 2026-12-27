import { missingColumnFromError } from "@/lib/auth/user-lookup-utils";

/**
 * Runs a query over `messages.html_body_key`, answering `whenPending` before migration 0074 added it. A file of its
 * own, because the mail deletes need it and `migration.ts` loads the modules, which import mail and so delete it.
 */
export async function beforeBodyColumn<T>(query: () => Promise<T>, whenPending: T): Promise<T> {
	try {
		return await query();
	} catch (error) {
		if (missingColumnFromError(error) === "html_body_key") return whenPending;
		throw error;
	}
}
