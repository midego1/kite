/**
 * A send was stopped because the content of these files of the message can no longer be read from storage. The message is
 * shown to the person who sends: nothing went out and the draft is as it was.
 */
export class MissingAttachmentError extends Error {
	constructor(readonly filenames: readonly string[]) {
		const names = filenames.map((name) => `"${name}"`).join(", ");
		super(
			filenames.length === 1
				? `The message was not sent: its file ${names} can no longer be read. Remove it or attach it again.`
				: `The message was not sent: its files ${names} can no longer be read. Remove them or attach them again.`,
		);
		this.name = "MissingAttachmentError";
	}
}
