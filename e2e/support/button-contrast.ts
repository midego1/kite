import { expect, type Locator } from "@playwright/test";

/**
 * How well a button's label reads (WCAG), as the browser draws it: its fill and those of everything it lies in, over
 * both black and white, whichever is worse. The page's own background is left out: a glass notice floats over the
 * page's sheets, which are not its parents and may be near white where the sky behind them is dark.
 */
function labelContrast(button: Locator): Promise<number> {
	return button.evaluate((element) => {
		const context = Object.assign(document.createElement("canvas"), { width: 1, height: 1 }).getContext("2d", {
			willReadFrequently: true,
		})!;
		const fills: string[] = [];
		for (let node: Element | null = element; node && node !== document.body; node = node.parentElement)
			fills.unshift(getComputedStyle(node).backgroundColor);
		const luminance = (layers: string[]) => {
			for (const layer of layers) {
				context.fillStyle = layer;
				context.fillRect(0, 0, 1, 1);
			}
			const [r, g, b] = [...context.getImageData(0, 0, 1, 1).data].map((value) => {
				const channel = value / 255;
				return channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
			});
			return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
		};
		const ratios = ["#000", "#fff"].map((backdrop) => {
			const paper = luminance([backdrop, ...fills]);
			const ink = luminance([backdrop, ...fills, getComputedStyle(element).color]);
			return (Math.max(paper, ink) + 0.05) / (Math.min(paper, ink) + 0.05);
		});
		return Math.min(...ratios);
	});
}

/** The label is readable at rest, under the pointer, pressed (without letting go on it) and with the keyboard's focus. */
export async function expectReadableStates(button: Locator, where: string): Promise<void> {
	const page = button.page();
	const readable = async (state: string) =>
		expect(await labelContrast(button), `${where}, ${state}`).toBeGreaterThanOrEqual(4.5);
	await page.mouse.move(0, 0);
	await readable("at rest");
	await button.hover();
	await readable("under the pointer");
	await page.mouse.down();
	await readable("pressed");
	await page.mouse.move(0, 0);
	await page.mouse.up();
	// The keyboard was used last, so the focus is a visible one.
	await page.keyboard.press("Shift");
	await button.focus();
	await expect(button).toBeFocused();
	expect(await button.evaluate((element) => element.matches(":focus-visible")), `${where}, focus shows`).toBe(true);
	await readable("with the keyboard's focus");
	await button.blur();
}
