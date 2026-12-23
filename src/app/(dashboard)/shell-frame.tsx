"use client";

import { Fragment, type ComponentType, type ReactNode } from "react";
import { AuthGuard } from "@/components/auth/auth-guard";
import type { AuthGuardProps } from "@/components/auth/auth-guard-types";
import { ComposeProvider } from "@/components/compose/compose-context";
import { FloatingComposer } from "@/components/compose/floating-composer";
import { DashboardNav } from "@/components/dashboard-nav";
import { DashboardNotices } from "@/components/dashboard-notices";
import { DrawerComposeButton } from "@/components/glass/drawer-compose-button";
import { GlassSheet } from "@/components/glass/glass-sheet";
import { GlassSky } from "@/components/glass/glass-sky";
import { ShellTitle } from "@/components/glass/shell-title";
import { useGlass, useGlassInbox } from "@/components/glass/use-glass-inbox";
import { MailboxProvider } from "@/components/mailbox-provider";
import { MailboxSelector } from "@/components/mailbox-selector";
import { MobileComposeFab } from "@/components/mobile-compose-fab";
import { MobileTabBar } from "@/components/mobile-tab-bar";
import { RouteTitle } from "@/components/route-title";
import { ShortcutsProvider } from "@/components/shortcuts";
import { MobileMenuButton, SidebarAside } from "@/components/sidebar-aside";
import { SidebarFrame } from "@/components/sidebar-frame";
import { SidebarProvider, useSidebar } from "@/components/sidebar-state";
import { MAIN_CONTENT_ID, SkipToContent } from "@/components/skip-to-content";
import { cn } from "@/lib/utils";

// The one app frame: its providers and its layout. The mail shell (dashboard-shell.tsx: Mail, Calendar, Booking) adds
// the assistant, mail search and the tour to it; every other signed-in page uses `SectionShell` below. It is its own
// file so that those pages do not load the assistant's code.

type ShellGuard = Omit<AuthGuardProps, "children" | "mode" | "allowAuthenticated">;

/** The providers every signed-in page has, in one order. `search` is the mail shell's own (the list's search). */
export function ShellProviders({
	guard,
	search: Search = Fragment,
	children,
}: {
	guard?: ShellGuard;
	search?: ComponentType<{ children: ReactNode }>;
	children: ReactNode;
}) {
	return (
		<AuthGuard {...guard}>
			<SidebarProvider mobileOverlay>
				<MailboxProvider>
					<ComposeProvider>
						<Search>
							<ShortcutsProvider>
								<RouteTitle />
								{children}
							</ShortcutsProvider>
						</Search>
					</ComposeProvider>
				</MailboxProvider>
			</SidebarProvider>
		</AuthGuard>
	);
}

/**
 * The phone's header: the menu, the page's actions and the account. In the glass design the rail is also a drawer from
 * 768 to 1023px; a page with a message list then carries its button in the list's header (the mail views, and any page
 * that marks itself `data-own-list-header`, as the Screener does), and every other page keeps this one.
 */
function ShellHeader({ actions }: { actions?: ReactNode }) {
	const { drawer } = useSidebar();
	const mailView = useGlassInbox();
	const shown = drawer && !mailView;
	return (
		<GlassSheet
			as="header"
			depth="middle"
			className={cn(
				"flex h-14 shrink-0 items-center gap-2 px-2 text-sm",
				shown ? "md:group-has-[[data-own-list-header]]/frame:hidden" : "md:hidden",
			)}
			classicClassName="w-full"
			glassClassName="mx-glass-gap mt-glass-gap h-12 md:mx-0 md:mt-0 md:mb-glass-gap"
		>
			<MobileMenuButton className={shown ? "md:flex" : undefined} />
			<ShellTitle />
			{shown && <DrawerComposeButton />}
			{actions}
			<MailboxSelector />
		</GlassSheet>
	);
}

/**
 * The frame: the sidebar (resizable, a sheet on phones), the page beside it, the phone's header, tab bar and compose
 * button, and, in the glass design, the sky behind and a gap around and between the sheets (`glass.css`).
 */
export function ShellFrame({
	sidebar,
	headerActions,
	children,
	after,
	composeButton = true,
}: {
	/** The menu inside the sidebar. */
	sidebar: ReactNode;
	/** Buttons in the phone header, before the account. */
	headerActions?: ReactNode;
	/** The page area, between the header and the tab bar. */
	children: ReactNode;
	/** What lies over the whole frame: the composer, a floating assistant. */
	after: ReactNode;
	/** False while something covers the phone's screen, whose own controls the compose button would lie on. */
	composeButton?: boolean;
}) {
	const glass = useGlass();
	return (
		// viewport-fit=cover (src/app/layout.tsx) makes env(safe-area-inset-*) resolve app-wide, not just at the bottom
		// the tab bar and the compose button already account for: a landscape phone or a device with rounded corners can
		// have a real left/right inset too.
		<div
			className={cn(
				"h-dvh overflow-hidden pl-[env(safe-area-inset-left)] pr-[env(safe-area-inset-right)]",
				glass ? "md:py-glass-gap" : "bg-[#f6f8fc]",
			)}
		>
			<GlassSky />
			<SkipToContent />
			{/* Only a box in the glass design: the gap beside the safe-area insets above. */}
			<div className={glass ? "h-full min-h-0 md:px-glass-gap" : "contents"}>
				<SidebarFrame
					sidebar={
						<SidebarAside className="md:w-full">
							<div className="h-full min-h-0">{sidebar}</div>
						</SidebarAside>
					}
				>
					<div className="group/frame flex h-full min-h-0 min-w-0 flex-col">
						<ShellHeader actions={headerActions} />
						<DashboardNotices slot="page" />
						{children}
						<MobileTabBar />
						{composeButton && <MobileComposeFab />}
					</div>
				</SidebarFrame>
			</div>
			{after}
		</div>
	);
}

/** The page of a section: one bordered panel, or in the glass design a sheet, unless it draws panels of its own. */
function SectionPage({ children }: { children: ReactNode }) {
	const glass = useGlass();
	return (
		// Without the glass design this wrapper has no box (`contents`).
		<GlassSheet
			depth="near"
			classicClassName="contents"
			glassClassName="flex min-h-0 min-w-0 flex-1 flex-col max-md:m-glass-gap"
		>
			<main
				id={MAIN_CONTENT_ID}
				tabIndex={-1}
				className={cn(
					"min-h-0 min-w-0 flex-1 overflow-y-auto overscroll-contain scrollbar-gutter-stable focus:outline-none md:has-[[data-page-panels]]:overflow-hidden md:has-[[data-page-panels]]:[scrollbar-gutter:auto] has-[[data-panel-header]]:[scrollbar-gutter:auto]",
					// In the glass design the sheet around it is the panel.
					glass
						? "rounded-[inherit]"
						: "bg-white max-md:rounded-t-xl md:my-2 md:me-2 md:rounded-xl md:border md:border-neutral-200 md:shadow-xs md:has-[[data-page-panels]]:border-transparent md:has-[[data-page-panels]]:bg-transparent md:has-[[data-page-panels]]:shadow-none",
				)}
			>
				{children}
			</main>
		</GlassSheet>
	);
}

/**
 * The frame of every page outside the mail shell (Settings, Admin and the module pages): the same sidebar and frame,
 * and the page as one panel on the page background. A page that draws its own panels marks its root with
 * `data-page-panels` (as the Settings and Admin layout does), and the frame then steps back like the inbox does for
 * its list and reader.
 */
export function SectionShell({ children, nav, ...guard }: ShellGuard & { children: ReactNode; nav?: ReactNode }) {
	return (
		<ShellProviders guard={guard}>
			<ShellFrame
				sidebar={
					nav ?? (
						<DashboardNav
							accountMenu={<MailboxSelector placement="sidebar" />}
							notices={<DashboardNotices slot="sidebar" />}
						/>
					)
				}
				after={<FloatingComposer />}
			>
				<SectionPage>{children}</SectionPage>
			</ShellFrame>
		</ShellProviders>
	);
}
