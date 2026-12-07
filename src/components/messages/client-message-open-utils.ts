/**
 * Whether the folder layout listing `listHref` draws `href` itself: the list, or one message of it
 * (`/inbox/<id>`), with or without a query. Anything else (another folder, Settings) is a route of its own.
 */
export function drawnByListLayout(href: string, listHref: string): boolean {
	const path = href.split(/[?#]/, 1)[0];
	return path === listHref || openedMessageId(href, listHref) !== null;
}

/** The message `href` opens in the folder layout listing `listHref`, or null for the list or any other address. */
export function openedMessageId(href: string, listHref: string): string | null {
	const path = href.split(/[?#]/, 1)[0];
	if (!path.startsWith(`${listHref}/`)) return null;
	const rest = path.slice(listHref.length + 1);
	return rest.length > 0 && !rest.includes("/") ? rest : null;
}
