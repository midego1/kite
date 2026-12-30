import type { Page } from "@playwright/test";
import { insertFullBackups, removeBackupRows } from "../../e2e/support/backups";
import { STORAGE_STATE } from "../../e2e/support/constants";
import { apiContext } from "../../e2e/support/helpers";

const MB = 1_000_000;
const DEMO_ROWS = ["0", "1", "2", "3", "4", "20"].map((day) => `bak_demo_${day}`);

async function turnOnFullBackups(): Promise<void> {
	const api = await apiContext(STORAGE_STATE);
	const { settings } = (await (await api.get("/api/backups")).json()) as { settings: Record<string, unknown> };
	await api.put("/api/backups", {
		data: { ...settings, enabled: true, includeObjects: true, retentionEnabled: true, retentionDays: 14 },
	});
	await api.dispose();
	// A capture that is tried again would insert the same ids twice.
	removeBackupRows(DEMO_ROWS);
}

/** Backups of an invented install: copies found again after the list was damaged, and copies nobody could check yet. */
export async function seedFoundCopiesDemo(): Promise<void> {
	await turnOnFullBackups();
	insertFullBackups([
		{ id: "bak_demo_0", daysAgo: 0, objects: { count: 1840, bytes: 214 * MB }, checks: { recovered: 14 } },
		{ id: "bak_demo_2", daysAgo: 2, objects: { count: 1838, bytes: 213 * MB }, checks: { unchecked: 120 } },
		{
			id: "bak_demo_4",
			daysAgo: 4,
			objects: { count: 1833, bytes: 213 * MB, failed: 3 },
			checks: { recovered: 9, kept: 3 },
			restore: { restored: 1833, unchecked: 120, present: 0, failed: 3, finishedAt: "2026-12-24T09:00:00.000Z" },
		},
	]);
}

/** Backups of an invented install whose file storage was out of reach for a few nights. */
export async function seedBackupDemo(): Promise<void> {
	await turnOnFullBackups();
	const all = { count: 1840, bytes: 214 * MB };
	insertFullBackups([
		{
			id: "bak_demo_0",
			daysAgo: 0,
			objects: { count: 1528, bytes: 171 * MB, failed: 312, unreachable: 312, missing: 2 },
			named: 4,
		},
		{ id: "bak_demo_1", daysAgo: 1, objects: { count: 1838, bytes: 213 * MB, failed: 2 }, named: 2 },
		{
			id: "bak_demo_3",
			daysAgo: 3,
			trigger: "manual",
			objects: { count: 1836, bytes: 213 * MB, missing: 4 },
			old: true,
		},
		{
			id: "bak_demo_20",
			daysAgo: 20,
			objects: { ...all, missing: 2 },
			restore: { restored: 12, present: 1516, failed: 0, unreachable: 312, finishedAt: "2026-12-24T09:00:00.000Z" },
		},
	]);
}

/** The list of an invented install while its database is restored: a real restore would sign the demo admin out. */
export async function mockBackupsDuringRestore(page: Page): Promise<void> {
	await turnOnFullBackups();
	insertFullBackups([
		{ id: "bak_demo_0", daysAgo: 0, objects: { count: 1210, bytes: 141 * MB } },
		{ id: "bak_demo_1", daysAgo: 1, objects: { count: 1838, bytes: 213 * MB } },
		{ id: "bak_demo_2", daysAgo: 2, objects: { count: 1836, bytes: 213 * MB } },
	]);
	await page.route("**/api/backups", async (route) => {
		if (route.request().method() !== "GET") return route.fallback();
		const response = await route.fetch();
		const data = (await response.json()) as { backups: ({ id: string } & Record<string, unknown>)[] };
		const demo = (day: string) => data.backups.find((backup) => backup.id === `bak_demo_${day}`)!;
		const empty = { filename: null, size: null, objectsStatus: null, completeness: "unfinished" };
		const backups = [
			{ ...demo("0"), ...empty, id: "bak_demo_manual", trigger: "manual", status: "queued", waitsForRestore: true },
			{ ...demo("0"), objectsStatus: "copying", completeness: "unfinished", waitsForRestore: true },
			demo("1"),
			{
				...demo("2"),
				...empty,
				status: "failed",
				error:
					"The last restore did not finish, so the database is not complete. Restore the previous data from the admin overview, then make a new backup.",
			},
		];
		await route.fulfill({ response, json: { ...data, backups } });
	});
}

/** What the pages say of a restore that is running, or of one that stopped half way and waits for somebody. */
export async function mockRestoreHealth(page: Page, state: "running" | "half"): Promise<void> {
	await turnOnFullBackups();
	insertFullBackups([
		{ id: "bak_demo_1", daysAgo: 1, objects: { count: 1838, bytes: 213 * MB } },
		{ id: "bak_demo_2", daysAgo: 2, objects: { count: 1836, bytes: 213 * MB } },
	]);
	const running = state === "running";
	const at = new Date().toISOString();
	const restore = {
		id: "rst_demo",
		status: running ? "restoring" : "failed",
		active: running,
		createdAt: at,
		finishedAt: running ? null : at,
		error: running ? null : "The file storage could not be reached",
		needsRecovery: !running,
		recovery: false,
		safetyBackup: { id: "bak_demo_safety", filename: "pre-restore-kite-2026-12-30.json" },
	};
	await page.route("**/api/backups/health", async (route) => {
		const response = await route.fetch();
		await route.fulfill({ response, json: { ...(await response.json()), restore } });
	});
}
