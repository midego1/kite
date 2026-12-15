import { index, integer, sqliteTable, text, uniqueIndex } from "drizzle-orm/sqlite-core";
import { messages, users } from "./index";

/**
 * Addresses a user's mail bounced from or was reported as spam by (migration 0116, ported from upstream Mailflare
 * #376): one row per user and address, filled only from returned mail (`src/lib/email/suppression.ts`). A send to
 * a listed address is refused until the user confirms it. `reportMessageId` is the latest report in the mailbox,
 * kept as evidence; deleting it keeps the entry.
 */
export const emailSuppressions = sqliteTable(
	"email_suppressions",
	{
		id: text("id").primaryKey(),
		userId: text("user_id")
			.notNull()
			.references(() => users.id, { onDelete: "cascade" }),
		/** Lower case, without a display name. */
		address: text("address").notNull(),
		reason: text("reason", { enum: ["bounce", "complaint"] }).notNull(),
		/** The bounce status (such as 5.1.1) or the complaint's feedback type, as the report gave it. */
		detail: text("detail"),
		reportMessageId: text("report_message_id").references(() => messages.id, { onDelete: "set null" }),
		reportCount: integer("report_count").notNull().default(1),
		createdAt: integer("created_at", { mode: "timestamp" })
			.notNull()
			.$defaultFn(() => new Date()),
		updatedAt: integer("updated_at", { mode: "timestamp" })
			.notNull()
			.$defaultFn(() => new Date()),
	},
	(t) => [
		uniqueIndex("email_suppressions_user_address_idx").on(t.userId, t.address),
		index("email_suppressions_report_idx").on(t.reportMessageId),
	],
);
