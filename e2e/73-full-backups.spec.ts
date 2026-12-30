import { expect, test } from "@playwright/test";
import { STORAGE_STATE, SUPPORT_ADDRESS } from "./support/constants";
import { insertFullBackups, removeBackupRows } from "./support/backups";
import { apiContext, deliverInbound, readBackups, uniqueToken } from "./support/helpers";

// These change the install's backup settings, so they run in order and put them back.
test.describe.configure({ mode: "serial" });

type Settings = Record<string, unknown> & { enabled: boolean; includeObjects: boolean };

async function readSettings(): Promise<Settings> {
	const api = await apiContext(STORAGE_STATE);
	const data = (await (await api.get("/api/backups")).json()) as { settings: Settings };
	await api.dispose();
	return data.settings;
}

async function saveSettings(settings: Settings): Promise<void> {
	const api = await apiContext(STORAGE_STATE);
	const response = await api.put("/api/backups", { data: settings });
	expect(response.ok(), await response.text()).toBe(true);
	await api.dispose();
}

let original: Settings;

test.beforeAll(async () => {
	original = await readSettings();
});

test.afterAll(async () => {
	if (original) await saveSettings(original);
});

test("retention stays visible and editable while automatic backups are off", async ({ page }) => {
	await saveSettings({ ...original, enabled: false });
	await page.goto("/backups");
	await expect(page.getByLabel("Enable Automatic backup")).not.toBeChecked({ timeout: 60_000 });
	await expect(page.getByLabel("Delete old backups automatically")).toBeVisible();
	await expect(page.getByLabel("Delete backups older than")).toBeVisible();
	await expect(page.getByLabel("Frequency")).toHaveCount(0);
});

test("a full backup copies the mail files and restores them", async ({ page }) => {
	test.setTimeout(180_000);
	const api = await apiContext(STORAGE_STATE);
	await deliverInbound(api, {
		from: `"Archivist" <archivist@outside.test>`,
		to: SUPPORT_ADDRESS,
		subject: `Full backup ${uniqueToken()}`,
	});

	await page.goto("/backups");
	const estimate = page.getByTestId("backup-objects-estimate");
	// The size is shown before a full backup ever runs, on request, so loading the page never counts every message.
	await estimate.getByRole("button", { name: "Estimate the size" }).click({ timeout: 60_000 });
	await expect(estimate).toContainText(/About [\d,]+ files, [\d.]+ (B|KB|MB) per backup/);
	await expect(estimate).toContainText(/Every full backup holds its own copy|kept until you delete them/);
	const toggle = page.getByLabel("Include mail files");
	await expect(toggle).not.toBeChecked();
	await toggle.click();
	await expect(toggle).toBeChecked();
	expect((await readSettings()).includeObjects).toBe(true);

	const before = new Set((await readBackups(api)).map((backup) => backup.id));
	await page.getByRole("button", { name: "Back up" }).click();
	let backupId = "";
	await expect
		.poll(
			async () => {
				const backup = (await readBackups(api)).find((item) => !before.has(item.id) && item.status !== "failed");
				backupId = backup?.id ?? "";
				return backup?.objectsStatus;
			},
			{ timeout: 120_000, intervals: [500, 1000, 2000] },
		)
		.toBe("completed");
	const done = (await readBackups(api)).find((item) => item.id === backupId)!;
	expect(done.objectsCount).toBeGreaterThan(0);

	const row = page
		.getByText(done.filename!, { exact: true })
		.locator("xpath=ancestor::div[contains(@class, 'items-center')][1]");
	await expect(row).toContainText(/With [\d,]+ mail files?,/);
	await row.getByTitle("Restore mail files").click();
	const confirm = page.getByRole("alertdialog", { name: "Restore the mail files of this backup?" });
	const started = page.waitForResponse(
		(response) => response.url().endsWith(`/api/backups/${backupId}/objects`) && response.request().method() === "POST",
	);
	await confirm.getByRole("button", { name: "Restore files" }).click();
	expect((await started).status()).toBe(202);
	// Nothing was lost, so every file is left as it is and the backup is back to completed.
	await expect
		.poll(async () => (await readBackups(api)).find((item) => item.id === backupId)?.objectsStatus, {
			timeout: 120_000,
			intervals: [500, 1000, 2000],
		})
		.toBe("completed");
	await page.reload();
	await expect(row).toContainText(/Last restore of mail files: 0 restored, [\d,]+ already there/, { timeout: 60_000 });

	// Deleting the backup also removes its copied files (on the queue).
	const removed = await api.delete(`/api/backups/${backupId}`);
	expect(removed.ok(), await removed.text()).toBe(true);
	await api.dispose();
});

test("an incomplete backup says so, names what is missing and warns before a restore", async ({ page }) => {
	const id = "bak_e2e_incomplete";
	insertFullBackups([
		{
			id,
			daysAgo: "newest",
			objects: { count: 40, bytes: 2_000_000, failed: 12, unreachable: 12, missing: 1 },
			named: 1,
		},
	]);
	try {
		await page.goto("/backups");
		const row = page
			.getByText("Incomplete: 12 mail files are not in this backup. The file storage could not be reached.")
			.locator("xpath=ancestor::div[contains(@class, 'items-center')][1]");
		await expect(row.getByText("incomplete", { exact: true })).toBeVisible({ timeout: 60_000 });
		await expect(row).toContainText("1 mail file was already gone from storage when this backup was made.");
		await expect(row.getByTitle("Retry copying mail files")).toBeEnabled();

		await row.getByRole("button", { name: "Show missing files" }).click();
		const missing = page.getByRole("dialog", { name: "Missing mail files" });
		await expect(missing.getByRole("heading", { name: "Not in this backup" })).toBeVisible();
		await expect(missing.getByRole("listitem").first()).toContainText("The file storage could not be reached");
		await page.keyboard.press("Escape");
		await expect(missing).toHaveCount(0);

		for (const [button, title] of [
			["Restore this backup", "Restore this backup?"],
			["Restore mail files", "Restore the mail files of this backup?"],
		]) {
			await row.getByTitle(button, { exact: true }).click();
			const confirm = page.getByRole("alertdialog", { name: title });
			await expect(confirm).toContainText("This backup is incomplete: 12 mail files are not in it.");
			await expect(confirm).toContainText("and 11 more");
			await confirm.getByRole("button", { name: "Cancel" }).click();
			await expect(confirm).toHaveCount(0);
		}

		await page.goto("/admin");
		await expect(page.getByText("The last backup is incomplete").first()).toBeVisible({ timeout: 60_000 });
	} finally {
		removeBackupRows([id]);
	}
});

test("a restore says which files came back without a check, and why one was refused", async ({ page }) => {
	const ids = ["bak_e2e_restored_unchecked", "bak_e2e_restored_refused"];
	const objects = { count: 40, bytes: 2_000_000 };
	const result = { present: 0, unreachable: 0, absent: 0, finishedAt: "2026-12-29T09:00:00.000Z" };
	const sample = [{ key: "inbound/e2e-cut-off.eml", why: "size" }];
	insertFullBackups([
		{ id: ids[0], daysAgo: "newest", objects, restore: { ...result, restored: 40, failed: 0, unchecked: 3 } },
		{ id: ids[1], daysAgo: "newest", objects, restore: { ...result, restored: 39, failed: 1, wrongSize: 1, sample } },
	]);
	try {
		await page.goto("/backups");
		await expect(page.getByText("40 restored (3 of them without a check)")).toContainText(
			"so they may not be right. A new backup can give a copy Kite can check, but not with every file storage.",
			{ timeout: 60_000 },
		);
		const refused = page.getByText("The copy of 1 file has another size than this backup noted");
		await expect(refused).toContainText("Restore the mail files of another backup that has what is missing.");
		const row = refused.locator("xpath=ancestor::div[contains(@class, 'items-center')][1]");
		await row.getByRole("button", { name: "Show missing files" }).click();
		const missing = page.getByRole("dialog", { name: "Missing mail files" });
		await expect(missing.getByRole("listitem")).toContainText(
			"The copy in this backup has another size than the backup noted, so it was cut off or changed and Kite did not put it back. Restore the mail files of another backup that has this file.",
		);
	} finally {
		removeBackupRows(ids);
	}
});

test("copies that were found again, or that nobody could check, are said on the row and before a restore", async ({
	page,
}) => {
	const cases = [
		{
			checks: { recovered: 14 },
			failed: 0,
			text: "Kite found 14 mail files it no longer named, checked them and uses them again.",
			badge: "completed",
			retry: false,
			warning: null,
		},
		{
			checks: { unchecked: 2 },
			failed: 0,
			text: "2 mail files in this backup could not be compared with the original yet or differ from it",
			badge: "completed",
			retry: true,
			warning:
				"says how many it put back without a check. A new backup can give a copy Kite can check, but not with every file storage.",
		},
		{
			checks: { kept: 3 },
			failed: 3,
			text: "They stay with the backup and are not used for a restore. For a complete backup, make a new one.",
			badge: "incomplete",
			retry: true,
			warning:
				"3 mail files were found in this backup, but Kite cannot tell whether they are right. A restore does not use them. A new backup can give a copy Kite can check, but not with every file storage.",
		},
		{
			checks: { searchUnfinished: true as const },
			failed: 0,
			text: "Kite could not finish making it again, so it may hold files it does not name.",
			badge: "completed",
			retry: true,
			warning: null,
		},
	];
	const ids = cases.map((_, index) => `bak_e2e_checks_${index}`);
	insertFullBackups(
		cases.map(({ checks, failed }, index) => ({
			id: ids[index],
			daysAgo: "newest" as const,
			objects: { count: 40, bytes: 2_000_000, failed },
			checks,
		})),
	);
	try {
		await page.goto("/backups");
		for (const { text, badge, retry, warning } of cases) {
			const row = page.getByText(text).locator("xpath=ancestor::div[contains(@class, 'items-center')][1]");
			await expect(row.getByText(badge, { exact: true })).toBeVisible({ timeout: 60_000 });
			await expect(row.getByTitle("Retry copying mail files")).toHaveCount(retry ? 1 : 0);
			if (!warning) continue;
			await row.getByTitle("Restore mail files", { exact: true }).click();
			const confirm = page.getByRole("alertdialog", { name: "Restore the mail files of this backup?" });
			await expect(confirm).toContainText(warning);
			await confirm.getByRole("button", { name: "Cancel" }).click();
			await expect(confirm).toHaveCount(0);
		}
	} finally {
		removeBackupRows(ids);
	}
});

test("a backup that waits for a restore says so, and one of a half restored database says what to do", async ({
	page,
}) => {
	const api = await apiContext(STORAGE_STATE);
	const [existing] = await readBackups(api);
	await api.dispose();
	const error =
		"The last restore did not finish, so the database is not complete. Restore the previous data from the admin overview, then make a new backup.";
	// A restore would sign everybody out and take the data of the other tests with it, so only the answer is made up.
	const row = (id: string, change: Record<string, unknown>) => ({
		...existing,
		id,
		filename: null,
		error: null,
		objectsStatus: null,
		waitsForRestore: false,
		...change,
	});
	await page.route("**/api/backups", async (route) => {
		if (route.request().method() !== "GET") return route.fallback();
		const response = await route.fetch();
		const data = (await response.json()) as { backups: unknown[] };
		const made = [
			row("bak_e2e_waits", { status: "queued", waitsForRestore: true }),
			row("bak_e2e_copy_waits", { status: "completed", objectsStatus: "copying", waitsForRestore: true }),
			row("bak_e2e_half", { status: "failed", completeness: "unfinished", error }),
		];
		await route.fulfill({ response, json: { ...data, backups: [...made, ...data.backups] } });
	});
	await page.goto("/backups");
	await expect(page.getByText("Waiting for the restore to finish, then this backup starts.")).toBeVisible({
		timeout: 60_000,
	});
	await expect(page.getByText("Waiting for the restore to finish, then copying the mail files goes on.")).toBeVisible();
	const why = page.getByText(error);
	await expect(why).toBeVisible();
	expect(await why.evaluate((node) => node.scrollWidth <= node.clientWidth)).toBe(true);
});

test("the list stays and says so while the storage cannot be reached", async ({ page }) => {
	// Only the answer is made up: a storage that is really away would fail the other tests.
	await page.route("**/api/backups", async (route) => {
		if (route.request().method() !== "GET") return route.fallback();
		const response = await route.fetch();
		await route.fulfill({ response, json: { ...(await response.json()), storageUnreachable: true } });
	});
	const id = "bak_e2e_storage_away";
	insertFullBackups([{ id, daysAgo: "newest", objects: { count: 40, bytes: 2_000_000, failed: 0 } }]);
	try {
		await page.goto("/backups");
		await expect(page.getByTestId("backups-storage-unreachable")).toContainText("cannot be reached right now", {
			timeout: 60_000,
		});
		await expect(page.getByTitle("Restore this backup").first()).toBeVisible();
	} finally {
		removeBackupRows([id]);
	}
});
