import { integer, sqliteTable, text } from "drizzle-orm/sqlite-core";

/**
 * The column migration 0117 adds to `app_settings`, as a narrow view of that table. It is kept off `appSettings` on
 * purpose: Drizzle names every column of a table in whole-row selects and inserts, so a deploy that runs before the
 * migration would fail every read of the settings row. Only `src/lib/preferences/default-inbox-design.ts` reads it.
 */
export const inboxDefaultSettings = sqliteTable("app_settings", {
	id: text("id").primaryKey(),
	/** Admin → General: the mail design a new account starts with; NULL until an admin chooses one. */
	defaultInboxDesign: text("default_inbox_design"),
	updatedAt: integer("updated_at", { mode: "timestamp" })
		.notNull()
		.$defaultFn(() => new Date()),
});
