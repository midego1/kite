"use client";

import { useT } from "@/lib/i18n/use-t";
import { CLIENT_MODULES } from "@/lib/modules/client-data";
import { mailMenuItems, type ModuleNavEntry } from "@/lib/modules/nav-utils";
import type { NavLink } from "../components-nav-types";
import { resolveNavIcon } from "./client-registry";
import { useModules } from "./modules-context";
import { useModuleNavCounts } from "./use-module-nav-counts";

/**
 * The mail menu's links to the pages of the modules on for this user, with their counts. `pinned` (Calendar and Drive)
 * are always listed. The others are in the command palette, and the menu lists them only while `listRest`, which is
 * when keyboard shortcuts are off and the palette has no key.
 */
export function useModuleSidebarLinks(listRest: boolean): { pinned: NavLink[]; rest: NavLink[] } {
	const t = useT();
	const { modules } = useModules();
	const items = mailMenuItems(CLIENT_MODULES, modules);
	const rest = listRest ? items.rest : [];
	const counts = useModuleNavCounts([...items.pinned, ...rest]);
	const toLink = (item: ModuleNavEntry): NavLink => ({
		href: item.href,
		label: t(item.label),
		icon: resolveNavIcon(item.icon),
		count: counts[item.id],
		currentOn: item.currentOn?.filter((href) => !rest.some((other) => other.href === href)),
	});
	return { pinned: items.pinned.map(toLink), rest: rest.map(toLink) };
}
