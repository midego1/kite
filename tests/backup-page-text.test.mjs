import assert from "node:assert/strict";
import { readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import test, { after } from "node:test";
import { pathToFileURL } from "node:url";
import { build } from "esbuild";
import { makeBundleDirectory } from "./support/bundle-directory.mjs";
import { root } from "./support/modules-bundle.mjs";

const directory = makeBundleDirectory("kite-backup-page-text-");
after(() => rmSync(directory, { recursive: true, force: true }));
await build({
	stdin: {
		contents: `
			export * from "./src/app/(admin)/backups/objects-text-utils.ts";
			export { planRetention } from "./src/lib/backups/retention-utils.ts";
			export { incompleteBackupText, summarizeBackupHealth } from "./src/lib/backups/health-utils.ts";
			export { attentionItems } from "./src/app/(admin)/admin/overview-utils.ts";
		`,
		resolveDir: root,
		sourcefile: "backup-page-text-entry.ts",
	},
	outfile: join(directory, "entry.mjs"),
	bundle: true,
	sourcemap: "inline",
	absWorkingDir: root,
	platform: "node",
	format: "esm",
	target: "node24",
	tsconfig: join(root, "tsconfig.json"),
	logLevel: "silent",
});
const lib = await import(pathToFileURL(join(directory, "entry.mjs")).href);

const backup = (overrides = {}) => ({
	id: "bak_1",
	status: "completed",
	error: null,
	completeness: "complete",
	kept: null,
	objectsStatus: "completed",
	objectsWaiting: false,
	waitsForRestore: false,
	objectsCount: 40,
	objectsSize: 2048,
	objectsMissing: 0,
	objectsFailed: 0,
	objectsUnreachable: 0,
	objectsUnchecked: 0,
	objectsChanged: 0,
	objectsRecovered: 0,
	objectsKept: 0,
	objectsSearchUnfinished: false,
	objectsMissingUnknown: false,
	objectsRestore: null,
	...overrides,
});
const lines = (overrides) => lib.copyLines(backup(overrides)).map((line) => `${line.tone}: ${line.text}`);
const badge = (overrides) => lib.backupBadge(backup(overrides)).label;
const HOLDS = "neutral: With 40 mail files, 2.0 KB";

test("a complete backup, a database backup and one still at work say only that", () => {
	assert.equal(badge(), "completed");
	assert.deepEqual(lines(), [HOLDS]);
	assert.equal(lib.hasMissingFiles(backup()), false);
	assert.deepEqual(lines({ objectsStatus: null }), []);
	assert.deepEqual(lines({ objectsStatus: "pending", status: "running" }), []);
	assert.deepEqual(lines({ objectsStatus: "pending" }), ["neutral: Waiting to copy the mail files"]);
	assert.deepEqual(lines({ objectsStatus: "copying", objectsFailed: 3 }), [
		"neutral: Copying mail files: 40 mail files, 2.0 KB so far",
	]);
	assert.deepEqual(lines({ objectsStatus: "restoring" }), ["neutral: Restoring mail files (40 mail files, 2.0 KB)"]);
	assert.equal(badge({ status: "failed", completeness: "unfinished", objectsStatus: null }), "failed");
});

test("what waits for a restore of the database says so, and what it does after it", () => {
	const waits = { waitsForRestore: true };
	const wait = "neutral: Waiting for the restore to finish, then";
	assert.deepEqual(lines({ ...waits, status: "queued", objectsStatus: null }), [`${wait} this backup starts.`]);
	assert.deepEqual(lines({ ...waits, status: "running", objectsStatus: null }), [`${wait} this backup starts again.`]);
	for (const objectsStatus of ["pending", "copying"])
		assert.deepEqual(lines({ ...waits, objectsStatus }), [`${wait} copying the mail files goes on.`]);
});

test("an incomplete backup says so in its badge, with how many files and why", () => {
	const short = (objectsFailed, objectsUnreachable) => ({
		completeness: "incomplete",
		objectsFailed,
		objectsUnreachable,
	});
	assert.equal(badge(short(3, 3)), "incomplete");
	assert.deepEqual(lines(short(1200, 1200)), [
		HOLDS,
		`error: Incomplete: ${(1200).toLocaleString()} mail files are not in this backup. The file storage could not be reached.`,
		"warning: Retry copying does not always help. If a file keeps failing, make a new backup.",
	]);
	assert.match(lines(short(1, 0))[1], /1 mail file is not in this backup\. It could not be read or copied\.$/);
	assert.match(lines(short(5, 0))[1], /They could not be read or copied\.$/);
	assert.match(lines(short(5, 3))[1], /could not be reached for 3, and 2 could not be read or copied\.$/);
	assert.deepEqual(lines({ ...short(3, 3), objectsStatus: "copying", objectsWaiting: true }), [
		HOLDS,
		"warning: 3 mail files could not be copied yet. Kite tries again within a few minutes.",
	]);
	assert.deepEqual(lines({ completeness: "incomplete", objectsStatus: "failed", error: "Stopped" }), [
		"error: Incomplete: copying the mail files failed: Stopped. 40 mail files, 2.0 KB so far.",
	]);
});

test("files that are gone are counted apart, and an old backup is not called complete or incomplete", () => {
	assert.equal(badge({ objectsMissing: 2 }), "completed");
	assert.deepEqual(lines({ objectsMissing: 2 }), [
		HOLDS,
		"neutral: 2 mail files were already gone from storage when this backup was made.",
	]);
	const both = lines({ completeness: "incomplete", objectsFailed: 3, objectsUnreachable: 3, objectsMissing: 1 });
	assert.equal(both.length, 4);
	assert.match(both[3], /^neutral: 1 mail file was already gone/);
	assert.equal(badge({ completeness: "unknown", objectsMissing: 2, objectsMissingUnknown: true }), "completed");
	assert.match(
		lines({ completeness: "unknown", objectsMissing: 2, objectsMissingUnknown: true })[1],
		/^warning: 2 mail files were not found\. .* Retry copying to find out\.$/,
	);
});

test("copies that were not checked, changed since or found again are said, each in a sentence of its own", () => {
	const unchecked = { completeness: "unknown", objectsUnchecked: 3 };
	const both = lines({ ...unchecked, objectsMissing: 1, objectsMissingUnknown: true });
	assert.match(both[2], /^warning: 1 mail file was not found/, "not called gone because other copies were not checked");
	assert.equal(badge(unchecked), "completed");
	assert.deepEqual(lines({ ...unchecked, objectsMissing: 1 }), [
		HOLDS,
		"warning: 3 mail files in this backup could not be compared with the original yet or differ from it, so Kite does not know whether they are right. Retry copying to check, or make a new backup.",
		"neutral: 1 mail file was already gone from storage when this backup was made.",
	]);
	assert.deepEqual(lines({ objectsChanged: 1 }), [
		HOLDS,
		"neutral: 1 mail file has changed since this backup was made. The backup keeps it as it was.",
	]);
	const kept = { completeness: "incomplete", objectsFailed: 3, objectsRecovered: 2, objectsKept: 1 };
	const found = lines(kept);
	assert.match(
		found[1],
		/^error: Incomplete: 2 mail files are not in this backup\./,
		"the one that was found is said apart",
	);
	assert.match(
		found[3],
		/^neutral: .* Kite found 2 mail files it no longer named, checked them and uses them again\.$/,
	);
	assert.match(
		found[4],
		/^warning: Incomplete: 1 mail file was found .* It stays with the backup and is not used for a restore\. For a complete backup, make a new one\.$/,
	);
	assert.equal(lines({ ...kept, objectsFailed: 1 }).length, 3);
	const files = { copy: [{ id: "0", why: "unverified", name: "plan.pdf" }], restore: [] };
	const warning = lib.restoreWarning(backup({ ...kept, objectsFailed: 1 }), files);
	assert.match(
		warning,
		/^1 mail file was found .* A restore does not use it\. A new backup can give a copy Kite can check, but not with every file storage\.\n• plan\.pdf$/,
	);
	assert.match(lines({ objectsSearchUnfinished: true })[1], /^warning: .* could not finish making it again/);
	assert.match(
		lib.restoreWarning(backup(unchecked), null),
		/^3 mail files .* says how many it put back without a check\. A new backup can give a copy Kite can check, but not with every file storage\.$/,
	);
});

test("a file that keeps failing says that Retry may not help and a new backup does", () => {
	const failed = lines({ completeness: "incomplete", objectsFailed: 1 });
	assert.ok(
		failed.some((line) =>
			line.includes("Retry copying does not always help. If a file keeps failing, make a new backup."),
		),
	);
});

test("a backup kept past its age says why", () => {
	assert.equal(lib.keptLine(backup()), null);
	for (const [kept, text] of [
		["complete", /last complete backup/],
		["unknown", /30 days longer/],
		["database", /last backup of the database/],
	])
		assert.match(lib.keptLine(backup({ kept })).text, text);
});

test("the last restore says what did not come back", () => {
	const line = (result, overrides) =>
		lib.restoreLine(
			backup({ objectsRestore: JSON.stringify({ failed: 0, finishedAt: "x", ...result }), ...overrides }),
		);
	assert.equal(lib.restoreLine(backup()), null);
	assert.equal(line({ restored: 1, present: 1 }, { objectsStatus: "restoring" }), null);
	assert.deepEqual(line({ restored: 1, present: 39 }), {
		text: "Last restore of mail files: 1 restored, 39 already there",
		tone: "neutral",
	});
	assert.deepEqual(line({ restored: 5, unchecked: 2, present: 35 }), {
		text: "Last restore of mail files: 5 restored (2 of them without a check), 35 already there. Kite could not compare the files restored without a check with the original, so they may not be right. A new backup can give a copy Kite can check, but not with every file storage.",
		tone: "warning",
	});
	assert.deepEqual(line({ restored: 38, present: 0, failed: 2, wrongSize: 1 }), {
		text: "Last restore of mail files: 38 restored, 0 already there, 2 could not be restored. The copy of 1 file has another size than this backup noted, so it was cut off or changed and Kite did not put it back. Restore the mail files of another backup that has what is missing.",
		tone: "error",
	});
	assert.equal(
		line({ restored: 37, present: 0, failed: 1, wrongSize: 1, unchecked: 2, unreachable: 1 }).text,
		"Last restore of mail files: 37 restored (2 of them without a check), 0 already there, 1 could not be restored, 1 not restored because the file storage was out of reach. Restore them again once the storage is back. The copy of 1 file has another size than this backup noted, so it was cut off or changed and Kite did not put it back. Restore the mail files of another backup that has what is missing. Kite could not compare the files restored without a check with the original, so they may not be right. A new backup can give a copy Kite can check, but not with every file storage.",
		"one full stop between the sentences, also when a file was refused and others have no check",
	);
	for (const language of ["nl", "ar"]) {
		const catalog = JSON.parse(readFileSync(join(root, `src/locales/${language}.json`), "utf8"));
		const said = Object.entries(catalog).filter(([key]) =>
			/^(\{count, plural, one \{The copy of # file has|Kite could not compare the files restored)/.test(key),
		);
		assert.equal(said.length, 2, language);
		for (const [, text] of said) assert.match(text, /[^.]\.$/, `${language} brings its own full stop`);
	}
	assert.match(
		line({ restored: 37, present: 0, failed: 3, wrongSize: 3 }).text,
		/3 could not be restored\. The copies of 3 files have another size .* Kite did not put them back\. Restore the mail files of another backup/,
	);
	assert.deepEqual(line({ restored: 1, present: 38, absent: 1 }), {
		text: "Last restore of mail files: 1 restored, 38 already there, 1 not in this backup and not in storage",
		tone: "warning",
	});
	assert.deepEqual(line({ restored: 0, present: 0, failed: 2, unreachable: 38, interrupted: true }), {
		text: "Last restore of mail files (interrupted): 0 restored, 0 already there, 2 could not be restored, 38 not restored because the file storage was out of reach. Restore them again once the storage is back",
		tone: "error",
	});
	const unreachable = JSON.stringify({ restored: 0, present: 0, failed: 0, unreachable: 4 });
	assert.equal(lib.hasMissingFiles(backup({ objectsRestore: unreachable })), true);
});

test("a restore warns before it starts and names what it knows", () => {
	assert.equal(lib.restoreWarning(backup(), null), null);
	const short = backup({ completeness: "incomplete", objectsFailed: 7, objectsUnreachable: 7, objectsMissing: 1 });
	const files = {
		copy: [
			...Array.from({ length: 6 }, (_, index) => ({ id: `${index}`, why: "unreachable", name: `Email "${index}"` })),
			{ id: "6", why: "gone", name: "plan.pdf" },
		],
		restore: [],
	};
	const warning = lib.restoreWarning(short, files);
	assert.match(
		warning,
		/^This backup is incomplete: 7 mail files are not in it\. The file storage could not be reached\./,
	);
	assert.match(warning, /• Email "0"\n(• .*\n){4}and 2 more\n\n1 mail file was already gone .*\n• plan\.pdf$/);
	assert.doesNotMatch(lib.restoreWarning(short, null), /•/, "without names it still says how many");
	assert.match(
		lib.restoreWarning(backup({ completeness: "unknown", objectsMissing: 2, objectsMissingUnknown: true }), null),
		/^This backup may be incomplete: 2 mail files were not found/,
	);
	const doubt = { copy: [{ id: "0", why: "unknown", name: "plan.pdf" }], restore: [] };
	assert.match(
		lib.restoreWarning(backup({ completeness: "unknown", objectsMissing: 1, objectsMissingUnknown: true }), doubt),
		/\n• plan\.pdf$/,
	);
	assert.match(lib.restoreWarning(backup({ objectsStatus: "failed" }), null), /stopped before it finished/);
});

const DAY = 86_400_000;
const now = new Date(Date.UTC(2026, 9, 30));
const aged = (id, days, overrides = {}) => ({
	...{ id, status: "completed", objectsStatus: "completed", objectsMissing: 0, objectsFailed: 0 },
	objectsCursor: null,
	createdAt: new Date(now.getTime() - days * DAY),
	...overrides,
});
const plan = (rows, includeObjects = true) => {
	const { expired, kept } = lib.planRetention(rows, { retentionDays: 7, includeObjects }, now);
	return { expired: [...expired].sort(), kept: Object.fromEntries(kept) };
};
const FAILED = { objectsFailed: 4 };
const UNKNOWN = { objectsMissing: 4 };
const DATABASE = { objectsStatus: null };

test("retention keeps the last complete backup, and never more than three past their age", () => {
	assert.deepEqual(plan([aged("new", 1), aged("old", 8)]), { expired: ["old"], kept: {} });
	assert.deepEqual(plan([aged("short", 1, FAILED), aged("good", 90), aged("older", 91)]), {
		expired: ["older"],
		kept: { good: "complete" },
	});
	const many = [
		...Array.from({ length: 20 }, (_, index) => aged(`failed-${index}`, 8 + index / 24, { status: "failed" })),
		aged("database", 10, DATABASE),
		...Array.from({ length: 20 }, (_, index) => aged(`short-${index}`, 11 + index / 24, FAILED)),
		...Array.from({ length: 20 }, (_, index) => aged(`unknown-${index}`, 13 + index / 24, UNKNOWN)),
		aged("good", 60),
		aged("older", 61),
	];
	const { kept, expired } = plan(many);
	assert.deepEqual(kept, { database: "database", "unknown-0": "unknown", good: "complete" });
	assert.equal(expired.length, many.length - 3);
});

test("retention keeps a backup of which nothing is known for 30 days more, and never beside a newer complete one", () => {
	const short = aged("short", 1, FAILED);
	assert.deepEqual(plan([short, aged("unknown", 36, UNKNOWN)]).kept, { unknown: "unknown" });
	assert.deepEqual(plan([short, aged("unknown", 38, UNKNOWN)]), { expired: ["unknown"], kept: {} });
	assert.deepEqual(plan([aged("good", 9), aged("unknown", 10, UNKNOWN)]).expired, ["unknown"]);
});

test("retention without full backups: the newest database is enough, a full one goes 30 days later", () => {
	const database = aged("database", 1, DATABASE);
	assert.deepEqual(plan([database, aged("full", 30)], false).kept, { full: "complete" });
	assert.deepEqual(plan([database, aged("full", 38)], false).expired, ["full"]);
	assert.deepEqual(plan([database, aged("full", 38)], true).kept, { full: "complete" });
	assert.deepEqual(plan([aged("a", 60, DATABASE), aged("b", 61, DATABASE)], false), {
		expired: ["b"],
		kept: { a: "complete" },
	});
});

test("retention leaves a backup that is being copied or restored alone", () => {
	const busy = [aged("copying", 20, { objectsStatus: "copying" }), aged("running", 20, { status: "running" })];
	assert.deepEqual(plan([aged("new", 1), ...busy]), { expired: [], kept: {} });
});

test("the overview warns about an incomplete last backup, and a failed one comes first", () => {
	const row = (overrides) => ({
		...{ id: "bak_1", trigger: "scheduled", size: 1, error: null, status: "completed" },
		...{ createdAt: now, startedAt: now, completedAt: now },
		...overrides,
	});
	const asked = {
		...aged("bak_1", 0),
		objectsFailed: 2,
		objectsCursor: '{"run":"copy","step":3,"exactAt":3,"unreachable":2}',
	};
	const summary = (overrides) =>
		lib.summarizeBackupHealth({
			...{ lastCompleted: row(), lastFinished: row(), lastAsked: asked, inProgress: false },
			automatic: { enabled: true, scheduleType: "daily", retentionEnabled: true, retentionDays: 7 },
			...overrides,
		});
	const attention = (backups) =>
		lib
			.attentionItems({ migrations: null, counts: null, databaseSize: null, backups }, true)
			.filter((item) => item.id.startsWith("backup"))
			.map((item) => [item.id, item.tone, item.detail]);
	assert.equal(summary().level, "incomplete");
	assert.deepEqual(attention(summary()), [
		["backup-incomplete", "warning", "2 mail files are not in it because the file storage could not be reached."],
	]);
	assert.equal(attention(summary({ lastFinished: row({ status: "failed" }) }))[0][0], "backup-failed");
	assert.equal(
		summary({ lastAsked: aged("bak_1", 0, UNKNOWN) }).level,
		"ok",
		"an old backup raises no alarm on a guess",
	);
	const stopped = { ...asked, objectsStatus: "failed" };
	assert.equal(attention(summary({ lastAsked: stopped }))[0][2], "Copying its mail files stopped before it finished.");
	assert.equal(
		lib.incompleteBackupText({ notCopied: 1, unreachable: 0, copyFailed: false }),
		"1 mail file is not in it.",
	);
	assert.equal(
		lib.incompleteBackupText({ notCopied: 3, unreachable: 1, copyFailed: false }),
		"3 mail files are not in it, 1 of them because the file storage could not be reached.",
	);
});
