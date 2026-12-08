"use client";

import { Menu } from "lucide-react";
import { usePathname } from "next/navigation";
import { useEffect, type ReactNode } from "react";
import { cn } from "@/lib/utils";
import { dropDrawerHandoff, runDrawerHandoff } from "./glass/drawer-handoff-utils";
import { GlassSheet } from "./glass/glass-sheet";
import { useGlassInbox } from "./glass/use-glass-inbox";
import { Sheet, SheetContent, SheetTitle } from "./ui/sheet";
import { holdMenuButtonFocus, menuButton, menuButtonNavigated } from "./menu-button-focus";
import { useSidebar } from "./sidebar-state";
import { useT } from "@/lib/i18n/use-t";

// The sheet opens from a menu button outside its Root, so focus goes back there on close. A phone's header, a list's
// header and the reader's toolbar can each carry one; the one on screen is the one that was used. A hidden list stays
// mounted and inert, with its button still laid out.
function afterClose() {
	holdMenuButtonFocus();
	runDrawerHandoff();
}

/**
 * The sidebar column; as an overlay a Sheet that slides in from the start of the line. The sheet stays in place in the
 * DOM (no portal), so the sidebar keeps its position in the page's reading order. In the glass design it is the smoked
 * sheet, the farthest back (`data-rail-ink` in `glass.css`).
 */
export function SidebarAside({ children, className }: { children: ReactNode; className?: string }) {
	const t = useT();
	const { mobile, mobileOpen, setMobileOpen } = useSidebar();
	const glass = useGlassInbox();
	const pathname = usePathname();

	// An effect on the path runs once the new page is committed.
	useEffect(() => menuButtonNavigated(), [pathname]);

	// An action waits only for the drawer that is closing: not past an unmount or a change between overlay and column,
	// and not once the drawer is open again.
	useEffect(() => dropDrawerHandoff, [mobile]);
	useEffect(() => {
		if (mobileOpen) dropDrawerHandoff();
	}, [mobileOpen]);

	if (mobile)
		return (
			<Sheet open={mobileOpen} onOpenChange={setMobileOpen}>
				<SheetContent
					portal={false}
					returnFocusTo={menuButton}
					afterReturnFocus={afterClose}
					side="start"
					closeLabel={t("Close menu")}
					aria-describedby={undefined}
					className={glass ? "glass-drawer" : "bg-[#f6f8fc]"}
				>
					<SheetTitle className="sr-only">{t("Menu")}</SheetTitle>
					<GlassSheet as="aside" depth="far" data-glass-drawer="" className={cn("h-full min-h-0 min-w-0", className)}>
						{children}
					</GlassSheet>
				</SheetContent>
			</Sheet>
		);

	return (
		<GlassSheet
			as="aside"
			depth="far"
			className={cn("relative z-30 h-full min-h-0 min-w-0 md:w-[var(--sidebar-width)]", className)}
			classicClassName="bg-[#f6f8fc]"
		>
			{children}
		</GlassSheet>
	);
}

export function MobileMenuButton({ className }: { className?: string }) {
	const t = useT();
	const { mobile, mobileOpen, toggle } = useSidebar();
	if (!mobile) return null;
	return (
		<button
			type="button"
			data-mobile-menu
			onClick={toggle}
			aria-label={t("Open menu")}
			aria-expanded={mobileOpen}
			className={cn(
				"flex h-10 w-10 shrink-0 items-center justify-center rounded-full text-neutral-600 hover:bg-neutral-200 pointer-coarse:h-11 pointer-coarse:w-11 md:hidden",
				className,
			)}
		>
			<Menu size={20} />
		</button>
	);
}
