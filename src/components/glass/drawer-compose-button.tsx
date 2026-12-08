"use client";

import { SquarePen } from "lucide-react";
import { useCompose } from "@/components/compose/compose-context";
import { useSidebar } from "@/components/sidebar-state";
import { Button } from "@/components/ui/button";
import { Tooltip } from "@/components/ui/tooltip";
import { useT } from "@/lib/i18n/use-t";

/** New message while the rail, which holds it, is a drawer. Phones have the floating button instead. */
export function DrawerComposeButton() {
	const t = useT();
	const { drawer } = useSidebar();
	const { openComposer } = useCompose();
	if (!drawer) return null;
	return (
		<Tooltip label={t("Compose new email")}>
			<Button
				type="button"
				variant="ghost"
				size="sm"
				data-glass-compose=""
				aria-label={t("Compose new email")}
				onClick={() => openComposer()}
				className="h-8 w-8 shrink-0 p-0 pointer-coarse:h-11 pointer-coarse:w-11 max-md:hidden"
			>
				<SquarePen className="h-4 w-4" />
			</Button>
		</Tooltip>
	);
}
