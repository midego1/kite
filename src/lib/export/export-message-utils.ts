/** On a finished export: how many of its messages are in the file as text only, because their HTML is gone from storage. */
export const TEXT_ONLY_COUNT_HEADER = "X-Kite-Text-Only";
/** The same for messages whose HTML is stored, but that the storage did not hand over. */
export const UNREADABLE_COUNT_HEADER = "X-Kite-Unreadable";

/** What a refused export says: `unread` messages still had to be read from storage that cannot be reached. */
export function unreadExportMessage(unread: number): string {
	const which =
		unread === 1 ? "1 message still had to be read from it" : `${unread} messages still had to be read from it`;
	return `The mail storage cannot be reached right now, and ${which}. Nothing was downloaded. Try the export again in a moment.`;
}

function countOf(header: string | null): number {
	const count = Number(header);
	return Number.isSafeInteger(count) && count > 0 ? count : 0;
}

/** What the page says beside a finished export, from its headers' values; null when the file is complete. */
export function textOnlyExportMessage(goneHeader: string | null, unreadableHeader: string | null): string | null {
	const [gone, unreadable] = [countOf(goneHeader), countOf(unreadableHeader)];
	const total = gone + unreadable;
	if (!total) return null;
	const which = total === 1 ? "1 message is in it" : `${total} messages are in it`;
	const their = total === 1 ? "its" : "their";
	const why =
		gone && unreadable
			? `the formatted version of ${gone} is no longer in storage, and that of ${unreadable} could not be read from it`
			: `${their} formatted version ${gone ? "is no longer in storage" : "could not be read from storage"}`;
	return `The file was downloaded, but ${which} as plain text only: ${why}.`;
}
