import type { BackupMissingFiles, NamedMissingFile } from "@/lib/backups/objects-types";
import { wasNotFound } from "@/lib/backups/objects-utils";
import { t } from "@/lib/i18n/translator";
import type { BackupItem } from "./types";
import { formatBackupSize, getStatusClass, parseObjectsRestore } from "./utils";

export type BackupLine = { text: string; tone: "neutral" | "warning" | "error" };

const WARNING_CLASS = "border-amber-200 bg-amber-50 text-amber-700";

const mailFiles = (count: number) => `${count.toLocaleString()} mail ${count === 1 ? "file" : "files"}`;
const are = (count: number) => (count === 1 ? "is" : "are");
const were = (count: number) => (count === 1 ? "was" : "were");

/** The word on a row: a backup that misses mail files never says just "completed". */
export function backupBadge(backup: BackupItem): { label: string; className: string } {
	if (backup.completeness === "incomplete") return { label: "incomplete", className: WARNING_CLASS };
	return { label: backup.status, className: getStatusClass(backup.status) };
}

/** Why files are not in the backup: out of reach, not readable, or some of each. */
function reasonText(failed: number, unreachable: number): string {
	const other = failed - unreachable;
	if (unreachable <= 0) return `${failed === 1 ? "It" : "They"} could not be read or copied.`;
	if (other <= 0) return "The file storage could not be reached.";
	return `The file storage could not be reached for ${unreachable.toLocaleString()}, and ${other.toLocaleString()} could not be read or copied.`;
}

const goneText = (count: number) =>
	`${mailFiles(count)} ${were(count)} already gone from storage when this backup was made.`;

const unknownText = (count: number) =>
	`${mailFiles(count)} ${were(count)} not found. When this backup was made, Kite could not yet tell files that are gone from files it could not reach.`;

const uncheckedText = (count: number) =>
	`${mailFiles(count)} in this backup could not be compared with the original yet or ${count === 1 ? "differs" : "differ"} from it, so Kite does not know whether ${count === 1 ? "it is" : "they are"} right.`;

/** Files without any copy: a copy that was found and cannot be checked counts as failed too, and is said apart. */
const withoutCopy = (backup: BackupItem) => Math.max(0, (backup.objectsFailed ?? 0) - backup.objectsKept);

const keptText = (count: number) =>
	`${mailFiles(count)} ${were(count)} found in this backup, but Kite cannot tell whether ${count === 1 ? "it is" : "they are"} right.`;

/** What a damaged list of files left behind, and what became of it. */
function searchLines(backup: BackupItem): BackupLine[] {
	const { objectsRecovered: recovered, objectsKept: kept, objectsSearchUnfinished: unfinished } = backup;
	const lines: BackupLine[] = [];
	if (recovered)
		lines.push({
			text: `The list of this backup was damaged. Kite found ${mailFiles(recovered)} it no longer named, checked ${recovered === 1 ? "it" : "them"} and uses ${recovered === 1 ? "it" : "them"} again.`,
			tone: "neutral",
		});
	if (kept)
		lines.push({
			text: `Incomplete: ${keptText(kept)} ${kept === 1 ? "It stays" : "They stay"} with the backup and ${are(kept)} not used for a restore. For a complete backup, make a new one.`,
			tone: "warning",
		});
	if (unfinished)
		lines.push({
			text: "The list of this backup was damaged, and Kite could not finish making it again, so it may hold files it does not name. Retry copying goes on with it.",
			tone: "warning",
		});
	return lines;
}

/** What a finished or waiting copy is short of, in full sentences; empty when nothing is missing. */
function shortfall(backup: BackupItem): BackupLine[] {
	const { objectsMissing } = backup;
	const failed = withoutCopy(backup);
	const lines: BackupLine[] = [];
	if (backup.objectsWaiting && failed)
		lines.push({
			text: `${mailFiles(failed)} could not be copied yet. Kite tries again within a few minutes.`,
			tone: "warning",
		});
	else if (failed) {
		lines.push({
			text: `Incomplete: ${mailFiles(failed)} ${are(failed)} not in this backup. ${reasonText(failed, backup.objectsUnreachable)}`,
			tone: "error",
		});
		lines.push({
			text: t("Retry copying does not always help. If a file keeps failing, make a new backup."),
			tone: "warning",
		});
	}
	const { objectsUnchecked: unchecked, objectsChanged: changed } = backup;
	if (unchecked)
		lines.push({ text: `${uncheckedText(unchecked)} Retry copying to check, or make a new backup.`, tone: "warning" });
	if (changed)
		lines.push({
			text: `${mailFiles(changed)} ${changed === 1 ? "has" : "have"} changed since this backup was made. The backup keeps ${changed === 1 ? "it" : "them"} as ${changed === 1 ? "it was" : "they were"}.`,
			tone: "neutral",
		});
	if (backup.objectsMissingUnknown && objectsMissing)
		lines.push({ text: `${unknownText(objectsMissing)} Retry copying to find out.`, tone: "warning" });
	else if (objectsMissing) lines.push({ text: goneText(objectsMissing), tone: "neutral" });
	return [...lines, ...searchLines(backup)];
}

/** What a backup waits with while the database is being restored. */
function restoreWaitText(backup: BackupItem): string {
	if (backup.status === "queued") return "Waiting for the restore to finish, then this backup starts.";
	if (backup.status === "running") return "Waiting for the restore to finish, then this backup starts again.";
	return "Waiting for the restore to finish, then copying the mail files goes on.";
}

/** What a backup holds besides the database, and what it waits for. */
export function copyLines(backup: BackupItem): BackupLine[] {
	if (backup.waitsForRestore) return [{ text: restoreWaitText(backup), tone: "neutral" }];
	const files = `${mailFiles(backup.objectsCount ?? 0)}, ${formatBackupSize(backup.objectsSize ?? 0)}`;
	const line = (text: string): BackupLine => ({ text, tone: "neutral" });
	switch (backup.objectsStatus) {
		case "pending":
			// The copy starts within minutes (from the five-minute check if not at once).
			return backup.status === "completed" ? [line("Waiting to copy the mail files")] : [];
		case "copying":
			return backup.objectsWaiting
				? [line(`With ${files}`), ...shortfall(backup)]
				: [line(`Copying mail files: ${files} so far`)];
		case "restoring":
			return [line(`Restoring mail files (${files})`), ...shortfall(backup)];
		case "failed":
			return [
				{
					text: `Incomplete: copying the mail files failed${backup.error ? `: ${backup.error}` : ""}. ${files} so far.`,
					tone: "error",
				},
			];
		case "completed":
			return [line(`With ${files}`), ...shortfall(backup)];
		default:
			return [];
	}
}

const KEPT_TEXT: Record<NonNullable<BackupItem["kept"]>, string> = {
	complete: "Kept past its age: this is the last complete backup.",
	unknown: "Kept 30 days longer: no newer backup is known to be complete.",
	database: "Kept past its age: this is the last backup of the database.",
};

export function keptLine(backup: BackupItem): BackupLine | null {
	return backup.kept ? { text: KEPT_TEXT[backup.kept], tone: "neutral" } : null;
}

/** How the last restore of the mail files went, with everything that did not come back. */
export function restoreLine(backup: BackupItem): BackupLine | null {
	const result = parseObjectsRestore(backup.objectsRestore);
	if (!result || backup.objectsStatus === "restoring") return null;
	const { restored, present, failed, unchecked = 0, wrongSize = 0, unreachable = 0, absent = 0, interrupted } = result;
	const without = unchecked ? ` (${t("{count} of them without a check", { count: unchecked })})` : "";
	const parts = [`${restored.toLocaleString()} restored${without}`, `${present.toLocaleString()} already there`];
	if (failed) parts.push(`${failed.toLocaleString()} could not be restored`);
	if (unreachable) parts.push(`${unreachable.toLocaleString()} not restored because the file storage was out of reach`);
	if (absent) parts.push(`${absent.toLocaleString()} not in this backup and not in storage`);
	const again = unreachable ? "Restore them again once the storage is back" : "";
	const note = unchecked
		? `${t("Kite could not compare the files restored without a check with the original, so they may not be right.")} ${t("A new backup can give a copy Kite can check, but not with every file storage.")}`
		: "";
	const refused = wrongSize
		? t(
				"{count, plural, one {The copy of # file has another size than this backup noted, so it was cut off or changed and Kite did not put it back.} other {The copies of # files have another size than this backup noted, so they were cut off or changed and Kite did not put them back.}} Restore the mail files of another backup that has what is missing.",
				{ count: wrongSize },
			)
		: "";
	const summary = `Last restore of mail files${interrupted ? " (interrupted)" : ""}: ${parts.join(", ")}`;
	// Some of these end with a full stop of their own.
	const text = [again, refused, note]
		.filter(Boolean)
		.reduce((said, next) => `${said}${said.endsWith(".") ? "" : "."} ${next}`, summary);
	const incomplete = failed > 0 || unreachable > 0 || !!interrupted;
	return {
		text,
		tone: incomplete ? "error" : absent || unchecked ? "warning" : "neutral",
	};
}

/** Whether there are files to name for this backup. */
export function hasMissingFiles(backup: BackupItem): boolean {
	const result = parseObjectsRestore(backup.objectsRestore);
	return !!(backup.objectsFailed || backup.objectsMissing || result?.failed || result?.unreachable || result?.absent);
}

function examples(files: NamedMissingFile[], total: number): string {
	if (!files.length) return "";
	const shown = files.slice(0, 5);
	const more = total - shown.length;
	const lines = shown.map((file) => `• ${file.name}`);
	if (more > 0) lines.push(`and ${more.toLocaleString()} more`);
	return `\n${lines.join("\n")}`;
}

/**
 * What a restore from this backup cannot bring back, said before it starts; null when it is known to hold everything.
 * `files` are the examples the server could name, null when it could not be asked.
 */
export function restoreWarning(backup: BackupItem, files: BackupMissingFiles | null): string | null {
	if (backup.objectsStatus === "failed")
		return "This backup is incomplete: copying its mail files stopped before it finished. Mail files that are not in it come back only if they are still in storage. Retry copying them first if you can.";
	const failed = withoutCopy(backup);
	const missing = backup.objectsMissing ?? 0;
	const named = files?.copy ?? [];
	const notCopied = named.filter((file) => !wasNotFound(file) && file.why !== "unverified");
	const notFound = named.filter(wasNotFound);
	const parts: string[] = [];
	if (failed)
		parts.push(
			`This backup is incomplete: ${mailFiles(failed)} ${are(failed)} not in it. ${reasonText(failed, backup.objectsUnreachable)} A restore brings ${failed === 1 ? "it" : "them"} back only if still in storage.${examples(notCopied, failed)}`,
		);
	if (backup.objectsKept)
		parts.push(
			`${keptText(backup.objectsKept)} A restore does not use ${backup.objectsKept === 1 ? "it" : "them"}. ${t("A new backup can give a copy Kite can check, but not with every file storage.")}${examples(
				named.filter((file) => file.why === "unverified"),
				backup.objectsKept,
			)}`,
		);
	if (backup.objectsUnchecked)
		parts.push(
			`${uncheckedText(backup.objectsUnchecked)} A restore uses ${backup.objectsUnchecked === 1 ? "it" : "them"} and says how many it put back without a check. ${t("A new backup can give a copy Kite can check, but not with every file storage.")}`,
		);
	if (missing)
		parts.push(
			`${backup.objectsMissingUnknown ? `This backup may be incomplete: ${unknownText(missing)}` : goneText(missing)}${examples(notFound, missing)}`,
		);
	return parts.join("\n\n") || null;
}
