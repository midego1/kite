"use client";

import { Menu } from "lucide-react";
import type { ReactNode } from "react";
import { cn } from "@/lib/utils";
import { GlassSheet } from "./glass/glass-sheet";
import { Sheet, SheetContent, SheetTitle } from "./ui/sheet";
import { useSidebar } from "./sidebar-state";
import { useT } from "@/lib/i18n/use-t";

// The sheet opens from the top bar's menu button, outside its Root, so focus goes back there on close.
const menuButton = () => document.querySelector<HTMLElement>("[data-mobile-menu]");

/**
 * The sidebar column; on phones a Sheet that slides in from the start of the line. The sheet stays in place in the DOM
 * (no portal), so the sidebar keeps its position in the page's reading order.
 */
export function SidebarAside({ children, className }: { children: ReactNode; className?: string }) {
	const t = useT();
	const { mobile, mobileOpen, setMobileOpen } = useSidebar();

	if (mobile)
		return (
			<Sheet open={mobileOpen} onOpenChange={setMobileOpen}>
				<SheetContent
					portal={false}
					returnFocusTo={menuButton}
					side="start"
					closeLabel="Close menu"
					aria-describedby={undefined}
					className="bg-[#f6f8fc]"
				>
					<SheetTitle className="sr-only">{t("Menu")}</SheetTitle>
					<aside className={cn("h-full min-h-0 min-w-0", className)}>{children}</aside>
				</SheetContent>
			</Sheet>
		);

	// In the glass design the rail is a sheet of its own. It stays frosted, not smoked, until its content is drawn for
	// dark glass.
	return (
		<GlassSheet
			as="aside"
			depth="middle"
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
