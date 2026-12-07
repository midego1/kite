import { and, eq, or } from "drizzle-orm";
import type { AppDatabase } from "@/db";
import { inJsonArray } from "@/db/chunk-utils";
import { mailboxAgentSettings } from "@/db/schema";
import { missingColumnFromError } from "@/lib/auth/user-lookup-utils";
import { isNoSuchTableError } from "@/lib/modules/state-utils";
import { aiOffMailboxIds } from "./mailbox-ai";

/** What a message list page needs of `mailbox_agent_settings`, for its suggestion badges and one-line summaries. */
export type ListAgentSettings = {
	/** Mailboxes with "No AI for this mailbox" on (`aiOffMailboxIds`). */
	aiOff: ReadonlySet<string>;
	/** Mailboxes with one-line summaries on, or null before migration 0072, when no row gets a line. */
	listSummaries: ReadonlySet<string> | null;
};

function pendingMigration(error: unknown): boolean {
	return isNoSuchTableError(error) || !!missingColumnFromError(error);
}

async function listSummariesOn(db: AppDatabase, mailboxIds: readonly string[]): Promise<Set<string> | null> {
	try {
		const rows = await db
			.select({ mailboxId: mailboxAgentSettings.mailboxId })
			.from(mailboxAgentSettings)
			.where(
				and(inJsonArray(mailboxAgentSettings.mailboxId, mailboxIds), eq(mailboxAgentSettings.listSummaries, true)),
			);
		return new Set(rows.map((row) => row.mailboxId));
	} catch (error) {
		if (pendingMigration(error)) return null;
		throw error;
	}
}

/**
 * Both switches of `mailbox_agent_settings` a list page reads, in one query instead of one per loader. While a
 * migration that adds either column is pending, each is read the way its own reader reads it, so the answer is the
 * same as reading them apart.
 */
export async function readListAgentSettings(
	db: AppDatabase,
	mailboxIds: readonly string[],
): Promise<ListAgentSettings> {
	if (mailboxIds.some((id) => typeof id !== "string" || !id)) throw new Error("A mailbox id is missing");
	const ids = [...new Set(mailboxIds)];
	if (ids.length === 0) return { aiOff: new Set(), listSummaries: new Set() };
	try {
		const rows = await db
			.select({
				mailboxId: mailboxAgentSettings.mailboxId,
				aiDisabled: mailboxAgentSettings.aiDisabled,
				listSummaries: mailboxAgentSettings.listSummaries,
			})
			.from(mailboxAgentSettings)
			// One JSON parameter: a list page or a user's mailboxes can pass D1's 100 bound parameters.
			.where(
				and(
					inJsonArray(mailboxAgentSettings.mailboxId, ids),
					or(eq(mailboxAgentSettings.aiDisabled, true), eq(mailboxAgentSettings.listSummaries, true)),
				),
			);
		return {
			aiOff: new Set(rows.filter((row) => row.aiDisabled).map((row) => row.mailboxId)),
			listSummaries: new Set(rows.filter((row) => row.listSummaries).map((row) => row.mailboxId)),
		};
	} catch (error) {
		if (!pendingMigration(error)) throw error;
		const [aiOff, listSummaries] = await Promise.all([aiOffMailboxIds(db, ids), listSummariesOn(db, ids)]);
		return { aiOff, listSummaries };
	}
}
