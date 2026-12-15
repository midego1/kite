import { sql } from "drizzle-orm";
import type { SQL } from "drizzle-orm";
import { messages } from "@/db/schema";

/** `messages` rows the full-text index (`messages_fts`, migration 0030) matches: the one place that reads it. */
export function ftsRowidCondition(match: string): SQL {
	return sql`${messages}.rowid IN (SELECT rowid FROM messages_fts WHERE messages_fts MATCH ${match})`;
}
