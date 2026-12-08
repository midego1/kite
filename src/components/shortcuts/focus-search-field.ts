/**
 * Moves to the page's search field, which carries `data-search-field`: its words are translated, so it is never
 * looked up by them. A field that is not on screen is passed over.
 */
export function focusSearchField(): void {
	const field = [...document.querySelectorAll<HTMLInputElement>("input[data-search-field]")].find(
		(input) => input.getClientRects().length > 0 && !input.closest("[inert]"),
	);
	field?.focus();
	field?.select();
}
