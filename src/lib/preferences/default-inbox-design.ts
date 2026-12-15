import { eq, sql } from "drizzle-orm";
import type { AppDatabase } from "@/db";
import { auditLogs } from "@/db/schema";
import { inboxDefaultSettings } from "@/db/schema/inbox-default";
import { userPreferences } from "@/db/schema/user-preferences";
import { missingColumnFromError } from "@/lib/auth/user-lookup-utils";
import { newId } from "@/lib/ids";
import type { LayoutInboxDesign } from "./layout-types";

export type DefaultInboxDesignSetting = {
	/** What a new account starts with. `classic`, the shipped default, until an admin chooses otherwise. */
	design: LayoutInboxDesign;
	/** Before migration 0117: nothing can be saved and new accounts get the shipped default. */
	migrationPending: boolean;
};

/**
 * Table-qualified: D1 reads an unknown bare double-quoted name as a string literal (see `pending-columns.ts`), so a
 * missing column would otherwise read as its own name instead of failing.
 */
const DESIGN_COLUMN = sql<string | null>`${inboxDefaultSettings}.${sql.identifier("default_inbox_design")}`;

export async function readDefaultInboxDesign(db: AppDatabase): Promise<DefaultInboxDesignSetting> {
	try {
		const [row] = await db
			.select({ design: DESIGN_COLUMN })
			.from(inboxDefaultSettings)
			.where(eq(inboxDefaultSettings.id, "default"))
			.limit(1);
		return { design: row?.design === "glass" ? "glass" : "classic", migrationPending: false };
	} catch (error) {
		if (!missingColumnFromError(error)) throw error;
		return { design: "classic", migrationPending: true };
	}
}

/**
 * `changedBy` names the admin who changes the design: the audit row then goes into the same batch as the setting, so
 * neither is kept without the other.
 */
export async function saveDefaultInboxDesign(
	db: AppDatabase,
	design: LayoutInboxDesign,
	changedBy: string | null = null,
): Promise<void> {
	const values = { defaultInboxDesign: design, updatedAt: new Date() };
	const save = db
		.insert(inboxDefaultSettings)
		.values({ id: "default", ...values })
		.onConflictDoUpdate({ target: inboxDefaultSettings.id, set: values });
	if (!changedBy) {
		await save;
		return;
	}
	await db.batch([
		save,
		db.insert(auditLogs).values({
			id: newId("aud"),
			actorUserId: changedBy,
			action: "inbox.default_design_changed",
			metadata: JSON.stringify({ design }),
		}),
	]);
}

/**
 * Called once, for an account that was just created: when the install's default is the glass design, it becomes the
 * new account's first layout choice, which the user can change like any other. Nothing is written for `classic` (the
 * shipped default), and a layout that already exists is left alone. A failure never undoes the account: before
 * migrations 0117 or 0080, or on any other error, the account simply starts with the shipped default.
 */
export async function applyDefaultInboxDesign(db: AppDatabase, userId: string): Promise<void> {
	try {
		const { design } = await readDefaultInboxDesign(db);
		if (design !== "glass") return;
		await db
			.insert(userPreferences)
			.values({ userId, layout: JSON.stringify({ inboxDesign: design }) })
			.onConflictDoNothing();
	} catch (error) {
		console.warn("Could not apply the default inbox design to the new account", error);
	}
}
