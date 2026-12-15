// Pure helpers of the glass design's rail.

/**
 * A chosen colour (a folder's, a mailbox's) in its shade on the smoked rail: part of the colour, the rest white. The
 * share and what it is mixed with are `--rail-swatch-share` and `--rail-swatch-toward` (`glass.css`), which the bright
 * pill of the current folder turns the other way, towards black.
 */
export function railTint(color: string): string;
export function railTint(color: string | undefined): string | undefined;
export function railTint(color: string | undefined): string | undefined {
	return color && `color-mix(in srgb, ${color} var(--rail-swatch-share, 100%), var(--rail-swatch-toward, #fff))`;
}

/** The All mailboxes swatch: up to three of the mailboxes' colours side by side. */
export function splitSwatch(colors: readonly string[]): string | undefined {
	const parts = colors.slice(0, 3).map(railTint);
	if (parts.length < 2) return parts[0];
	const stops = parts.map((color, i) => `${color} ${(i * 100) / parts.length}% ${((i + 1) * 100) / parts.length}%`);
	return `linear-gradient(90deg, ${stops.join(", ")})`;
}

const SYSTEM_VIEW = /^\/(?:inbox|starred|snoozed|sent|drafts|archived|spam|trash)(?=\/|$)/;

/**
 * Where choosing a mailbox in the rail leads. A mailbox filters what is listed, so the folder on screen stays; a user
 * folder belongs to one mailbox, so it gives way to the Inbox. An open message is closed either way.
 */
export function mailboxFilterHref(pathname: string): string {
	return SYSTEM_VIEW.exec(pathname)?.[0] ?? "/inbox";
}
