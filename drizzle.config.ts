import { defineConfig } from "drizzle-kit";

export default defineConfig({
	schema: [
		"./src/db/schema/index.ts",
		"./src/db/schema/agent-auto-read.ts",
		"./src/db/schema/backups.ts",
		"./src/db/schema/agent-writing.ts",
		"./src/db/schema/modules.ts",
		"./src/db/schema/passkeys.ts",
		"./src/db/schema/conversation-notes.ts",
		"./src/db/schema/email-suppressions.ts",
		"./src/db/schema/finance.ts",
		"./src/db/schema/drive.ts",
		"./src/db/schema/storage.ts",
		"./src/db/schema/screener.ts",
		"./src/db/schema/telemetry.ts",
	],
	out: "./drizzle/migrations",
	dialect: "sqlite",
});
