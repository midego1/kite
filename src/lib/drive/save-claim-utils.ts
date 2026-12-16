/**
 * Client ids for Save to Drive (`POST /api/drive/attachments/[id]/save` with `id`, S1 of the macOS plan): the app names
 * the file it asks for, so a request it sends again after a lost answer or a timeout never makes a second copy. The
 * calendar's client event ids (B9) work the same way.
 */

const CLIENT_DRIVE_ID = /^drv_[A-Za-z0-9_-]{21,36}$/;

/** Whether a value is an id a client may choose for a saved file: `drv_` and 21 to 36 letters, digits, `_` or `-`. */
export function isClientDriveId(value: unknown): value is string {
	return typeof value === "string" && CLIENT_DRIVE_ID.test(value);
}

/**
 * How long a copy may stay unfinished before a request naming its id takes it over. A request whose client went away
 * may be stopped by the platform between reserving the row and finishing the copy, which leaves the row `uploading`;
 * the next try with that id starts the copy again instead of waiting for the daily purge.
 */
const SAVE_TAKEOVER_MS = 10 * 60_000;

export type SaveClaim =
	/** Nothing has the id: save under it. */
	| { kind: "free" }
	/** This save already made the file: answer it again. */
	| { kind: "replay" }
	/** This save is still copying: the client asks again later. */
	| { kind: "in_progress" }
	/** This save stopped while copying long ago: start it again under the same id. */
	| { kind: "stale" }
	/** Another file has the id, or one the caller cannot reach: nothing is written. */
	| { kind: "taken" };

/**
 * What an id the client chose names. `row` is the item with that id, if any, and `role` the caller's role on it (null
 * when they cannot reach it). Only a file made from the same attachment, in a place the caller can still edit or own,
 * counts as this save.
 */
export function judgeSaveClaim(
	row: { kind: string; sourceAttachmentId: string | null; status: string; updatedAt: Date } | null,
	attachmentId: string,
	role: string | null,
	now: Date,
): SaveClaim {
	if (!row) return { kind: "free" };
	if (row.kind !== "file" || row.sourceAttachmentId !== attachmentId || (role !== "owner" && role !== "edit"))
		return { kind: "taken" };
	if (row.status !== "uploading") return { kind: "replay" };
	return now.getTime() - row.updatedAt.getTime() >= SAVE_TAKEOVER_MS ? { kind: "stale" } : { kind: "in_progress" };
}
