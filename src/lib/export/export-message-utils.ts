/** On a finished export: how many of its messages are in the file as text only, because their body is gone from storage. */
export const TEXT_ONLY_COUNT_HEADER = "X-Kite-Text-Only";

/** What a refused export says: `unread` messages still had to be read from storage that cannot be reached. */
export function unreadExportMessage(unread: number): string {
	const which =
		unread === 1 ? "1 message still had to be read from it" : `${unread} messages still had to be read from it`;
	return `The mail storage cannot be reached right now, and ${which}. Nothing was downloaded. Try the export again in a moment.`;
}

/** What the page says beside a finished export, from the header's value; null when the file is complete. */
export function textOnlyExportMessage(header: string | null): string | null {
	const count = Number(header);
	if (!Number.isSafeInteger(count) || count < 1) return null;
	return count === 1
		? "The file was downloaded, but 1 message is in it as plain text only: its formatted version is no longer in storage."
		: `The file was downloaded, but ${count} messages are in it as plain text only: their formatted version is no longer in storage.`;
}
