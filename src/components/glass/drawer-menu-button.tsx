"use client";

import { Menu } from "lucide-react";
import { useSidebar } from "@/components/sidebar-state";
import { Button } from "@/components/ui/button";
import { useT } from "@/lib/i18n/use-t";

/**
 * The rail's menu button where it is a drawer on a window wider than a phone (glass design, below 1024px). Phones have
 * theirs in the header.
 */
export function DrawerMenuButton() {
	const t = useT();
	const { mobileOpen, toggle } = useSidebar();
	return (
		<Button
			type="button"
			variant="ghost"
			size="sm"
			data-mobile-menu=""
			aria-label={t("Open menu")}
			aria-expanded={mobileOpen}
			onClick={toggle}
			className="h-8 w-8 shrink-0 p-0 text-neutral-500 hover:text-neutral-900 pointer-coarse:h-11 pointer-coarse:w-11 max-md:hidden"
		>
			<Menu className="h-4 w-4" />
		</Button>
	);
}
