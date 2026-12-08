"use client";

import { useT } from "@/lib/i18n/use-t";
import { CLIENT_MODULES } from "@/lib/modules/client-data";
import { moduleNavItems } from "@/lib/modules/nav-utils";
import type { ModuleNavPlacement } from "@/lib/modules/module-types";
import type { NavLink } from "../components-nav-types";
import { resolveNavIcon } from "./client-registry";
import { useModules } from "./modules-context";
import { useModuleNavCounts } from "./use-module-nav-counts";

/** Where modules declare the pages they once listed in the mail menu and the account menu. */
const PLACEMENTS: readonly ModuleNavPlacement[] = ["mailbox-selector", "sidebar", "account-menu"];

/**
 * The pages of the modules on for this user, one link each, with their counts. The command palette lists them; the
 * mail menu does so only while `listed`, which is when keyboard shortcuts are off and the palette has no key.
 */
export function useModuleSidebarLinks(listed: boolean): NavLink[] {
	const t = useT();
	const { modules } = useModules();
	const items = listed ? PLACEMENTS.flatMap((placement) => moduleNavItems(CLIENT_MODULES, placement, modules)) : [];
	// A module that declares one page in two places is listed once, with the entry that has a count.
	const byHref = new Map(items.map((item) => [item.href, item]));
	const unique = [...byHref.values()];
	const counts = useModuleNavCounts(unique);
	return unique.map((item): NavLink => ({
		href: item.href,
		label: t(item.label),
		icon: resolveNavIcon(item.icon),
		count: counts[item.id],
	}));
}
