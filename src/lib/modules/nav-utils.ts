import type { ModuleId, ModuleManifest, ModuleNavItem, ModuleNavPlacement } from "./module-types";

export type ModuleNavEntry = ModuleNavItem & { moduleId: ModuleId };

/**
 * The navigation items modules contribute to one placement, for the modules that are on, ordered by
 * `order` and then by registry order. `enabled` omitted (a client that has not heard from the server
 * yet) lists every module, since the server answers 404 for the ones that are off anyway.
 */
export function moduleNavItems(
	manifests: readonly Pick<ModuleManifest, "id" | "nav">[],
	placement: ModuleNavPlacement,
	enabled?: readonly ModuleId[],
): ModuleNavEntry[] {
	return manifests
		.filter((manifest) => !enabled || enabled.includes(manifest.id))
		.flatMap((manifest) =>
			manifest.nav.filter((item) => item.placement === placement).map((item) => ({ ...item, moduleId: manifest.id })),
		)
		.sort((a, b) => a.order - b.order);
}

/** Where modules declare the pages the mail menu can list. */
const MAIL_MENU_PLACEMENTS: readonly ModuleNavPlacement[] = ["mailbox-selector", "sidebar", "account-menu"];

/**
 * The pages of the modules that are on, for the mail menu, one entry each. A module that declares one page in two
 * places is listed once, with the later entry (the one that can have a count), which is `pinned` when any of its
 * entries is and covers the `currentOn` pages of whichever entry names them. `pinned` pages are always listed; `rest`
 * only while the command palette has no key.
 */
export function mailMenuItems(
	manifests: readonly Pick<ModuleManifest, "id" | "nav">[],
	enabled?: readonly ModuleId[],
): { pinned: ModuleNavEntry[]; rest: ModuleNavEntry[] } {
	const items = MAIL_MENU_PLACEMENTS.flatMap((placement) => moduleNavItems(manifests, placement, enabled));
	const byHref = new Map<string, ModuleNavEntry>();
	for (const item of items) {
		const kept = byHref.get(item.href);
		const currentOn = item.currentOn ?? kept?.currentOn;
		byHref.set(item.href, {
			...item,
			pinned: item.pinned || kept?.pinned,
			...(currentOn && { currentOn }),
		});
	}
	const unique = [...byHref.values()];
	return { pinned: unique.filter((item) => item.pinned), rest: unique.filter((item) => !item.pinned) };
}
