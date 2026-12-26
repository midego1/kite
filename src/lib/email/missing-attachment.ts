import { StorageOutOfReachError } from "@/lib/storage/out-of-reach";

/**
 * A send was stopped because the content of these files of the message can no longer be read from storage. The message is
 * shown to the person who sends: nothing went out and the draft is as it was.
 */
export class MissingAttachmentError extends Error {
	constructor(readonly files: readonly { id: string; filename: string }[]) {
		const names = files.map(({ filename }) => `"${filename}"`).join(", ");
		super(
			files.length === 1
				? `The message was not sent: its file ${names} can no longer be read. Remove it or attach it again.`
				: `The message was not sent: its files ${names} can no longer be read. Remove them or attach them again.`,
		);
		this.name = "MissingAttachmentError";
	}
}

/**
 * What a route answers when a stored file could not be read, or null for any other error: a lost one by its text and the
 * attachment ids the composer then shows so each can be removed, inline ones too; one out of reach to be tried again.
 */
export function storedFileRefusal(error: unknown): Response | null {
	if (error instanceof MissingAttachmentError) {
		const missing = error.files.map(({ id }) => id);
		return Response.json({ error: error.message, code: "ATTACHMENT_MISSING", missing }, { status: 409 });
	}
	if (error instanceof StorageOutOfReachError) return Response.json({ error: error.message }, { status: 503 });
	return null;
}
