import { useT } from "@/lib/i18n/use-t";
import Link from "next/link";
import type { DragEvent, MouseEvent } from "react";
import { useEffect, useState } from "react";

import { cn, isActiveNavPath } from "@/lib/utils";
import { usePathname, useRouter } from "next/navigation";
import { getMessageDragData } from "@/lib/messages/drag-utils";
import { useKeyChanged } from "@/hooks/use-synced-state";
import { useSelectedMailbox } from "./mailbox-provider";
import { useSidebar } from "./sidebar-state";
import { useGlass } from "./glass/use-glass-inbox";
import { railTint } from "./glass/rail-utils";
import { useCompose } from "./compose/compose-context";
import { Tooltip } from "./ui/tooltip";
import { preloadMailboxPage } from "./components-nav-utils";
import type { NavLink } from "./components-nav-types";
import {
	RAIL_BADGE_CLASS,
	RAIL_ICON_SIZE,
	RAIL_ITEM_CLASS,
	RAIL_STRIP_ICON_SIZE,
	RAIL_STRIP_ITEM_CLASS,
	RAIL_TOOLTIP_CLASS,
	railBadgeLabel,
} from "./sidebar-rail-utils";

/** The route decides, unless the link says (a link with a search in its address cannot be told from the route). */
function isNavLinkActive(link: NavLink, pathname: string): boolean {
	return link.active ?? (!!link.href && isActiveNavPath(pathname, link.href));
}

/** A plain click runs the link's own handler; a click that opens it elsewhere (Cmd, Ctrl, Shift, Alt) does not. */
function runOnSelect(link: NavLink, event: MouseEvent<HTMLAnchorElement>): void {
	if (!event.metaKey && !event.ctrlKey && !event.shiftKey && !event.altKey) link.onSelect?.();
}

/**
 * Whether a click on the link goes to another route, so the progress bar has a route change to wait for: not for a link
 * to the page already open (the sidebar's Inbox on an Inbox that is narrowed to an account only drops `?via=`), nor for
 * a click that opens it elsewhere.
 */
function changesRoute(link: NavLink, active: boolean, pathname: string, event: MouseEvent<HTMLAnchorElement>): boolean {
	if (!link.preloadMessages || active || pathname === link.href) return false;
	return !(event.metaKey || event.ctrlKey || event.shiftKey || event.altKey);
}

/**
 * A link that says it is the current place marks itself; the others keep the markup they always had. In the glass
 * design every current link does, since its look hangs on it.
 */
function ariaCurrentOf(link: NavLink, active: boolean, glass: boolean): "page" | undefined {
	return link.active || (glass && active) ? "page" : undefined;
}

/**
 * The icon rail's part of an item after its icon: the count, and in the glass design's strip the word under the icon
 * (`glass-shell.css` lays both out).
 */
function RailItemEnd({ link, strip }: { link: NavLink; strip: boolean }) {
	const count = typeof link.count === "number" && link.count > 0 ? railBadgeLabel(link.count) : null;
	return (
		<>
			{strip && !link.primary && <span className="rail-strip-label">{link.label}</span>}
			{count && <span className={strip ? "rail-strip-count" : RAIL_BADGE_CLASS}>{count}</span>}
		</>
	);
}

/** What `glass.css` finds a menu item by; the icon rail's items have no inset. */
const navItemData = (minimal: boolean) => ({ "data-nav-item": "", "data-nav-inset": minimal ? undefined : "" });

type Props = {
	link: NavLink;
	iconClassName?: string;
	labelClassName?: string;
	wrap?: boolean;
};
export function NavItem({ link, iconClassName, labelClassName, wrap }: Props) {
	const t = useT();
	const pathname = usePathname();
	const router = useRouter();
	const { openComposer } = useCompose();
	const { mailboxScope } = useSelectedMailbox();
	const { minimal, setMobileOpen } = useSidebar();
	const glass = useGlass();
	const [dragOver, setDragOver] = useState(false);
	const [navigationProgress, setNavigationProgress] = useState<number | null>(null);

	// Only a route change completes the bar.
	if (useKeyChanged(pathname) && navigationProgress !== null) setNavigationProgress(100);

	useEffect(() => {
		if (navigationProgress !== 100) return;
		const timer = window.setTimeout(() => setNavigationProgress(null), 220);
		return () => window.clearTimeout(timer);
	}, [navigationProgress]);

	useEffect(() => {
		if (navigationProgress === null || navigationProgress >= 90) return;
		const timer = window.setTimeout(() => {
			setNavigationProgress((current) => (current === null || current >= 100 ? current : Math.min(90, current + 8)));
		}, 80);
		return () => window.clearTimeout(timer);
	}, [navigationProgress]);

	if (!link.href) {
		return <span className="flex-1" />;
	}

	const Icon = link.icon;
	if (!Icon) return null;
	const active = isNavLinkActive(link, pathname);
	const iconColor = minimal ? link.railIconColor : link.iconColor;
	const strip = minimal && glass;
	const railIconSize = strip ? RAIL_STRIP_ICON_SIZE : RAIL_ICON_SIZE;
	const classes = cn(
		"flex h-9 items-center gap-3 rounded-lg text-sm text-neutral-700 transition-colors",
		// The rail keeps its 40px squares on a narrow window; only the phone sheet (never minimal) grows its rows.
		minimal ? (strip ? RAIL_STRIP_ITEM_CLASS : RAIL_ITEM_CLASS) : "max-md:min-h-11 max-md:text-base",
		active ? "bg-blue-100 text-blue-900 font-medium" : "hover:bg-neutral-200/60 hover:text-neutral-900",
		dragOver && "bg-blue-50 text-blue-900 ring-1 ring-blue-200",
		// Zero's "New email": a full-width muted button rather than a coloured slab.
		link.primary &&
			"mb-2 h-9 justify-center rounded-lg border border-neutral-200 bg-neutral-100 px-3 font-medium text-neutral-900 hover:bg-neutral-200",
		link.primary && minimal && "mb-0 h-10 w-10 rounded-xl px-0",
		wrap && !minimal && "h-auto min-h-9 items-start py-2",
	);
	const dropProps = link.onMessageDrop
		? {
				onDragOver: (event: DragEvent) => {
					event.preventDefault();
					event.dataTransfer.dropEffect = "move";
					setDragOver(true);
				},
				onDragLeave: () => setDragOver(false),
				onDrop: (event: DragEvent) => {
					const payload = getMessageDragData(event.dataTransfer);
					setDragOver(false);
					if (!payload) return;
					event.preventDefault();
					link.onMessageDrop?.(payload.messageIds);
				},
			}
		: {};

	if (link.href === "/compose") {
		const composeButton = (
			<button
				type="button"
				onClick={() => {
					// Opening the composer changes no route, so the phone menu has to close itself or it stays on top.
					setMobileOpen(false);
					openComposer();
				}}
				className={cn(!minimal && "ms-3", classes)}
				{...navItemData(minimal)}
				data-rail-primary={link.primary ? "" : undefined}
				// "Compose" stays in the name, which is what the shortcut help, tests and screen reader users know.
				aria-label={t("Compose new email")}
				{...dropProps}
			>
				<Icon
					size={minimal ? railIconSize : 16}
					style={{ color: minimal ? undefined : link.iconColor }}
					className={iconClassName}
				/>
				{!minimal && <span>{link.label}</span>}
				{!minimal && typeof link.count === "number" && link.count > 0 && (
					<span data-nav-count="" className="ms-auto me-1 text-xs font-medium tabular-nums text-neutral-500">
						{link.count > 99 ? "99+" : link.count}
					</span>
				)}
				{minimal && <RailItemEnd link={link} strip={strip} />}
			</button>
		);
		return minimal && link.label ? (
			<Tooltip label={link.label} placement="right" className={RAIL_TOOLTIP_CLASS}>
				{composeButton}
			</Tooltip>
		) : (
			composeButton
		);
	}

	// Intent (hover, focus, press) warms the route and its first page of mail, so
	// the click itself navigates immediately and usually renders from cache.
	function preload() {
		if (!link.preloadMessages || active) return;
		// Both calls are no-ops when the route or list is already cached.
		router.prefetch(link.href!);
		void preloadMailboxPage(link.href!, mailboxScope ?? undefined).catch(() => undefined);
	}

	function navigate(event: MouseEvent<HTMLAnchorElement>) {
		runOnSelect(link, event);
		if (!changesRoute(link, active, pathname, event)) return;
		preload();
		setNavigationProgress(12);
		// The bar is cosmetic; never leave it hanging if the route change fails.
		window.setTimeout(
			() => setNavigationProgress((current) => (current !== null && current < 100 ? null : current)),
			5_000,
		);
	}

	const navLink = (
		<Link
			href={link.href}
			// No prefetch on sight: a mail folder warms on intent (preload), and the other links are seldom followed.
			prefetch={false}
			onClick={navigate}
			onPointerEnter={preload}
			onPointerDown={preload}
			onFocus={preload}
			aria-label={minimal ? link.label : undefined}
			title={link.title}
			aria-current={ariaCurrentOf(link, active, glass)}
			{...navItemData(minimal)}
			className={cn(!minimal && "ms-3 px-3", classes)}
			{...dropProps}
		>
			<Icon
				// className={minimal ? "h-4 w-4" : "h-5 w-5"}
				style={{ color: glass ? railTint(iconColor) : iconColor }}
				size={minimal ? railIconSize : 16}
				className={cn(!minimal && "max-md:h-5 max-md:w-5", wrap && !minimal && "mt-0.5 shrink-0", iconClassName)}
			/>
			{!minimal && (
				<span
					className={cn(
						"flex-1",
						wrap && "min-w-0 break-words leading-5 max-md:leading-6",
						labelClassName,
						typeof link.count === "number" && link.count > 0 && "font-medium text-neutral-900",
					)}
				>
					{link.label}
				</span>
			)}
			{!minimal && typeof link.count === "number" && link.count > 0 && (
				<span
					data-nav-count=""
					className={cn(
						// Counts are right-aligned and muted, as in Zero's sidebar.
						"ms-auto me-0.5 text-xs font-medium tabular-nums text-neutral-500",
						wrap && "shrink-0 leading-5",
					)}
				>
					{link.count > 99 ? "99+" : link.count}
				</span>
			)}
			{minimal && <RailItemEnd link={link} strip={strip} />}
		</Link>
	);

	return (
		<>
			{navigationProgress !== null && (
				<div className="fixed inset-x-0 top-0 z-[120] h-1 bg-blue-100">
					<div
						className="h-full bg-blue-600 transition-[width] duration-100 ease-out"
						style={{ width: `${navigationProgress}%` }}
					/>
				</div>
			)}
			{minimal && link.label && !strip ? (
				<Tooltip label={link.label} placement="right" className={RAIL_TOOLTIP_CLASS}>
					{navLink}
				</Tooltip>
			) : (
				navLink
			)}
		</>
	);
}
