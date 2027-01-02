const onScreen = (element: HTMLElement) => element.getClientRects().length > 0 && !element.closest("[inert]");

/**
 * Moves to the page's search field, which carries `data-search-field`: its words are translated, so it is never
 * looked up by them. A field that is not on screen is passed over; where the page shows a button in its place until it
 * is wanted (`data-search-opener`, the glass mail list), that is pressed instead, and the field takes the focus itself.
 */
export function focusSearchField(): void {
	const field = [...document.querySelectorAll<HTMLInputElement>("input[data-search-field]")].find(onScreen);
	if (field) {
		field.focus();
		field.select();
		return;
	}
	[...document.querySelectorAll<HTMLElement>("[data-search-opener]")].find(onScreen)?.click();
}
