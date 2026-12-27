export const DELETE_OBJECTS_KIND = "mail.delete_objects";

/** The audit action naming the files of deleted mail that stayed in their store, listed in Admin → Activity. */
export const MAIL_FILES_LEFT_ACTION = "email.files_left_in_storage";

/** Files of mail that is already deleted, which a store could not delete yet. */
export type DeleteObjectsMessage = {
	kind: typeof DELETE_OBJECTS_KIND;
	keys: string[];
	/** The stores that did not delete them; empty when any of the stores may hold them. */
	stores: string[];
	/** When they were to be deleted first (epoch milliseconds). */
	since: number;
};

export function isDeleteObjectsMessage(payload: unknown): payload is DeleteObjectsMessage {
	const message = payload as Partial<DeleteObjectsMessage> | null;
	return (
		typeof message === "object" &&
		message?.kind === DELETE_OBJECTS_KIND &&
		Array.isArray(message.keys) &&
		Array.isArray(message.stores) &&
		typeof message.since === "number"
	);
}

/** As many as one audit row lists, and few enough for the requests one queue run may make. */
const KEYS_PER_MESSAGE = 100;
/** Queue messages hold 128 KB; an object key holds at most 1,024 bytes, and older ones contain a file name. */
const CHARACTERS_PER_MESSAGE = 40_000;

/** The queue messages that remember `left`, each small enough for the queue. */
export function deleteObjectsMessages(
	left: { keys: readonly string[]; stores: readonly string[] },
	since: number,
): DeleteObjectsMessage[] {
	const parts: string[][] = [];
	let size = Infinity;
	for (const key of left.keys) {
		size += key.length;
		if (size > CHARACTERS_PER_MESSAGE || parts.at(-1)!.length >= KEYS_PER_MESSAGE) {
			parts.push([]);
			size = key.length;
		}
		parts.at(-1)!.push(key);
	}
	return parts.map((keys) => ({ kind: DELETE_OBJECTS_KIND, keys, stores: [...left.stores], since }));
}
