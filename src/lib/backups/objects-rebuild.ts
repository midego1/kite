import { ATTACHMENT_OBJECT_ROWS_SQL } from "@/lib/email/attachment-storage-utils";
import type { BackupObjectsCopyRun, BackupObjectsManifestPart } from "./objects-types";
import type { Ledger } from "./objects-files";
import { addPart, atOnce, filesOf, filterPart, moveCopyRun, startAgain } from "./objects-utils";
import {
	beforeBodyColumn,
	BODY_KEY_COLUMN,
	changed,
	ManifestDamagedError,
	putManifestPart,
	readManifestPart,
	type HeldCopy,
	type ReadManifestPart,
} from "./objects-store";

/** Old parts one message settles; each may cost about ten subrequests. */
const MERGE_PARTS_PER_MESSAGE = 15;

const IN_LIST = "IN (SELECT value FROM json_each(?))";
const RAWS = `SELECT raw_r2_key AS key FROM messages WHERE raw_r2_key ${IN_LIST}`;
const ATTACHMENTS = `SELECT r2_key AS key FROM message_attachments WHERE ${ATTACHMENT_OBJECT_ROWS_SQL} AND r2_key ${IN_LIST}`;
const BODIES = `SELECT 'bodies/' || id || '.html' AS key FROM messages WHERE ${BODY_KEY_COLUMN} IS NOT NULL AND id ${IN_LIST}`;

/** Those of `keys` that the database still names, which the walk has therefore just listed again. */
export async function namedInDatabase(env: CloudflareEnv, keys: string[]): Promise<Set<string>> {
	const query = async (sql: string, list: string[]) => {
		const { results } = await env.DB.prepare(sql).bind(JSON.stringify(list)).all<{ key: string }>();
		return results.map((row) => row.key);
	};
	const ids = keys.flatMap((key) => /^bodies\/(.+)\.html$/.exec(key)?.[1] ?? []);
	const bodies = beforeBodyColumn(
		() => query(BODIES, ids),
		async () => [],
	);
	return new Set((await Promise.all([query(RAWS, keys), query(ATTACHMENTS, keys), bodies])).flat());
}

export const keyOf = (entry: unknown) => (entry as { key?: unknown } | null)?.key;

/** `<kind>/<rest>`, like every mail file; what is not even that names no file. */
const namesFile = (entry: unknown) => /^[a-z][\w-]*\/./.test(String(keyOf(entry)));

/**
 * What an old part says that nothing else does: its files of mail that is no longer in the database. An entry that
 * names no file goes; when a file is lost with it, the new list is one short (`mergeStep`).
 */
async function onlyHere(env: CloudflareEnv, part: ReadManifestPart): Promise<ReadManifestPart> {
	const keys = [...part.objects.map((object) => object.key), ...part.missing, ...part.failed, ...(part.kept ?? [])];
	const unread = part.unread.filter(namesFile);
	const named = await namedInDatabase(env, [...keys, ...unread.map((entry) => keyOf(entry) as string)]);
	return {
		...filterPart(part, (key) => !named.has(key)),
		unread: unread.filter((entry) => !named.has(keyOf(entry) as string)),
	};
}

/**
 * The second half of a rebuild. The walk has listed every file of the database in new parts, so each old part is cut
 * down to the files only it names, and one that is damaged becomes empty. Until its turn an old part stays as it was,
 * so a rebuild that stops halfway has lost nothing. A new list that is shorter than the old one has lost files of
 * deleted mail that only a damaged part named: they count as failed until the search that follows (`searchStep`) finds
 * their copies.
 */
export async function mergeStep(
	env: CloudflareEnv,
	held: HeldCopy & { ledger: Ledger },
): Promise<{ next: BackupObjectsCopyRun; done: boolean }> {
	const { run, prefix } = held;
	const { oddSizes } = held.ledger;
	const { parts, tries, exact } = run.rebuild!;
	const most = atOnce(run, MERGE_PARTS_PER_MESSAGE);
	let next = run;
	let number = run.rebuild!.part;
	let inexact = false;
	for (let reads = 0; number <= parts && reads < most; reads++, number++) {
		const part = await readManifestPart(env, prefix, number, run.partNames).catch((error: unknown) => {
			if (error instanceof ManifestDamagedError) return null;
			throw error;
		});
		const left = part ? await onlyHere(env, part) : { objects: [], missing: [], failed: [], unread: [] };
		let learned = false;
		if (oddSizes)
			for (const { key, size } of part?.objects ?? [])
				if (oddSizes[key] === null) {
					oddSizes[key] = size;
					learned = true;
				}
		if (learned) {
			const saved = await changed(
				env,
				"UPDATE backups SET objects_cursor = ? WHERE id = ? AND objects_status = 'copying' AND objects_cursor = ?",
				JSON.stringify({ ...run, oddSizes }),
				held.backupId,
				JSON.stringify(run),
			);
			if (!saved) throw new Error("The copy changed while its list was being made again");
			run.oddSizes = { ...oddSizes };
		}
		const { unread, ...kept } = left;
		const written: BackupObjectsManifestPart = { ...kept, objects: [...kept.objects, ...(unread as never[])] };
		await putManifestPart(env, held, number, written);
		next = addPart(next, kept, exact);
		next = { ...next, failed: next.failed + unread.length };
		inexact ||= !exact && kept.missing.length > 0;
	}
	next = moveCopyRun(next, run.step + 1);
	if (inexact) next.exactAt = undefined;
	if (number <= parts) return { next: { ...next, rebuild: { ...run.rebuild!, part: number } }, done: false };
	const lost = Math.max(0, filesOf(run.rebuild!.before) - filesOf(next));
	next.failed += lost;
	const after = { rebuild: undefined, rebuilt: true as const, again: startAgain(true, tries) };
	const search = { lost, keys: [] };
	return { next: { ...next, ...after, search, recovered: undefined, searchUnfinished: undefined }, done: true };
}
