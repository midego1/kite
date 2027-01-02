import { getDb } from "@/db";
import { inJsonArray } from "@/db/chunk-utils";
import { messageAttachments, messages } from "@/db/schema";
import { createLogger } from "@/lib/logger.mjs";
import { listAccessibleMailboxIds } from "@/lib/mailboxes/access";
import { eq, or } from "drizzle-orm";
import { isHiddenDraft } from "@/lib/messages/draft-privacy-utils";
import type { BackupMissingFiles, BackupObjectsRestoreResult, MissingFile, NamedMissingFile } from "./objects-types";
import { addToSample, copyMark, missingFilesOf, parseObjectsRun } from "./objects-utils";
import { loadBackup, readManifest, readManifestPart, type Backup } from "./objects-store";

const log = createLogger("backups");

/** Manifest parts read to find a few names for a copy that did not keep any. */
const SEARCHED_PARTS = 20;

function parseRestoreSample(value: string | null): MissingFile[] {
	try {
		return (JSON.parse(value ?? "null") as BackupObjectsRestoreResult | null)?.sample ?? [];
	} catch {
		return [];
	}
}

/** The copy's own examples, or, for a backup from before it kept any, the first ones its manifest names. */
async function copySample(env: CloudflareEnv, backup: Backup): Promise<MissingFile[]> {
	const mark = copyMark(parseObjectsRun(backup.objectsCursor));
	let sample = mark.sample ?? [];
	if (sample.length || !backup.objectsPrefix || !(backup.objectsFailed || backup.objectsMissing)) return sample;
	try {
		const parts = (await readManifest(env, backup.objectsPrefix))?.parts ?? 0;
		for (let part = 1; part <= Math.min(parts, SEARCHED_PARTS) && !sample.length; part++)
			sample = addToSample(
				sample,
				missingFilesOf(await readManifestPart(env, backup.objectsPrefix, part, mark.partNames), !!mark.exact),
			);
	} catch (error) {
		// The counts are known without it; only the names stay out.
		log.warn("backup.missing_names_unavailable", { backupId: backup.id, error });
	}
	return sample;
}

type Viewer = Parameters<typeof listAccessibleMailboxIds>[1];

/** Names a file by its mail, as far as the database still has it and the viewer may open it. */
async function namesOf(env: CloudflareEnv, viewer: Viewer, keys: string[]): Promise<Map<string, string>> {
	const names = new Map<string, string>();
	if (!keys.length) return names;
	const db = getDb(env);
	const own = new Set(await listAccessibleMailboxIds(db, viewer));
	const mail = {
		subject: messages.subject,
		mailboxId: messages.mailboxId,
		status: messages.status,
		userId: messages.userId,
	};
	const [mails, files] = await Promise.all([
		db
			.select({ id: messages.id, rawKey: messages.rawR2Key, ...mail })
			.from(messages)
			.where(
				or(
					inJsonArray(messages.rawR2Key, keys),
					inJsonArray(
						messages.id,
						keys.flatMap((key) => /^bodies\/(.+)\.html$/.exec(key)?.[1] ?? []),
					),
				),
			),
		db
			.select({ key: messageAttachments.r2Key, filename: messageAttachments.filename, ...mail })
			.from(messageAttachments)
			.innerJoin(messages, eq(messages.id, messageAttachments.messageId))
			.where(inJsonArray(messageAttachments.r2Key, keys)),
	]);
	const visible = (row: (typeof mails)[number] | (typeof files)[number]) =>
		!!row.mailboxId && own.has(row.mailboxId) && !isHiddenDraft(row, viewer.id);
	const name = (key: string, text: string, row: Parameters<typeof visible>[0]) => {
		if (visible(row)) names.set(key, text);
		else if (!names.has(key)) names.set(key, "A file of mail in another person's mailbox");
	};
	for (const row of mails) {
		const subject = row.subject || "(no subject)";
		if (row.rawKey) name(row.rawKey, `Email "${subject}"`, row);
		name(`bodies/${row.id}.html`, `Text of "${subject}"`, row);
	}
	for (const row of files) name(row.key, `${row.filename}, attached to "${row.subject || "(no subject)"}"`, row);
	return names;
}

/** A few of the files a backup does not have, and that its last restore did not bring back, by name. */
export async function listMissingFiles(
	env: CloudflareEnv,
	backupId: string,
	viewer: Viewer,
): Promise<BackupMissingFiles | null> {
	const backup = await loadBackup(env, backupId);
	if (!backup) return null;
	const copy = await copySample(env, backup);
	const restore = parseRestoreSample(backup.objectsRestore);
	const names = await namesOf(env, viewer, [...new Set([...copy, ...restore].map((file) => file.key))]);
	const named = (files: MissingFile[]): NamedMissingFile[] =>
		files.map(({ key, why }, index) => ({
			id: String(index),
			name: names.get(key) ?? "A file of mail that is no longer in Kite",
			why,
		}));
	return { copy: named(copy), restore: named(restore) };
}
