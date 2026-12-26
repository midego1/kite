import type { BackupMissingFiles, NamedMissingFile } from "@/lib/backups/objects-types";
import { wasNotFound } from "@/lib/backups/objects-utils";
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

/** What a finished or waiting copy is short of, in full sentences; empty when nothing is missing. */
function shortfall(backup: BackupItem): BackupLine[] {
	const { objectsFailed, objectsMissing } = backup;
	const lines: BackupLine[] = [];
	if (backup.objectsWaiting && objectsFailed)
		lines.push({
			text: `${mailFiles(objectsFailed)} could not be copied yet. Kite tries again within a few minutes.`,
			tone: "warning",
		});
	else if (objectsFailed)
		lines.push({
			text: `Incomplete: ${mailFiles(objectsFailed)} ${are(objectsFailed)} not in this backup. ${reasonText(objectsFailed, backup.objectsUnreachable)}`,
			tone: "error",
		});
	if (objectsMissing && backup.completeness === "unknown")
		lines.push({ text: `${unknownText(objectsMissing)} Retry copying to find out.`, tone: "warning" });
	else if (objectsMissing) lines.push({ text: goneText(objectsMissing), tone: "neutral" });
	return lines;
}

/** What a backup holds besides the database. */
export function copyLines(backup: BackupItem): BackupLine[] {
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
	const { restored, present, failed, unreachable = 0, absent = 0, interrupted } = result;
	const parts = [`${restored.toLocaleString()} restored`, `${present.toLocaleString()} already there`];
	if (failed) parts.push(`${failed.toLocaleString()} could not be restored`);
	if (unreachable) parts.push(`${unreachable.toLocaleString()} not restored because the file storage was out of reach`);
	if (absent) parts.push(`${absent.toLocaleString()} not in this backup and not in storage`);
	const again = unreachable ? ". Restore them again once the storage is back" : "";
	const incomplete = failed > 0 || unreachable > 0 || !!interrupted;
	return {
		text: `Last restore of mail files${interrupted ? " (interrupted)" : ""}: ${parts.join(", ")}${again}`,
		tone: incomplete ? "error" : absent ? "warning" : "neutral",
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
	const failed = backup.objectsFailed ?? 0;
	const missing = backup.objectsMissing ?? 0;
	const named = files?.copy ?? [];
	const notCopied = named.filter((file) => !wasNotFound(file));
	const notFound = named.filter(wasNotFound);
	const parts: string[] = [];
	if (failed)
		parts.push(
			`This backup is incomplete: ${mailFiles(failed)} ${are(failed)} not in it. ${reasonText(failed, backup.objectsUnreachable)} A restore brings ${failed === 1 ? "it" : "them"} back only if still in storage.${examples(notCopied, failed)}`,
		);
	if (missing)
		parts.push(
			`${backup.completeness === "unknown" ? `This backup may be incomplete: ${unknownText(missing)}` : goneText(missing)}${examples(notFound, missing)}`,
		);
	return parts.join("\n\n") || null;
}
