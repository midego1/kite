"use client";

import * as Popover from "@radix-ui/react-popover";
import { MoreHorizontal } from "lucide-react";
import { usePathname } from "next/navigation";
import { useEffect, useId, useState, type ReactNode } from "react";
import { useInterfaceDirection } from "@/components/interface-direction-provider";
import { RAIL_STRIP_ICON_SIZE, RAIL_STRIP_ITEM_CLASS, railBadgeLabel } from "@/components/sidebar-rail-utils";
import { ExpandedMenu, useSidebar } from "@/components/sidebar-state";
import { useKeyChanged } from "@/hooks/use-synced-state";
import { useT } from "@/lib/i18n/use-t";
import { MESSAGE_DRAG_MIME } from "@/lib/messages/drag-utils";

/**
 * The strip's "More": everything the expanded menu lists and the strip has no room for, drawn as in that menu, in a
 * panel beside the strip. Dragged mail opens it for as long as the drag lasts, so its folders can be dropped on.
 */
export function RailMore({ waiting, children }: { waiting: number; children: ReactNode }) {
	const t = useT();
	const rtl = useInterfaceDirection() === "rtl";
	const pathname = usePathname();
	const { setMenuOverResizeHandle } = useSidebar();
	const waitingId = useId();
	const [open, setOpen] = useState(false);
	const [peeking, setPeeking] = useState(false);
	if (useKeyChanged(pathname)) setOpen(false);

	useEffect(() => {
		// The panel lies over the strip's resize handle, which would otherwise take its clicks.
		setMenuOverResizeHandle(open);
		return () => setMenuOverResizeHandle(false);
	}, [open, setMenuOverResizeHandle]);

	useEffect(() => {
		if (!peeking) return;
		// After the drop's own handler, which needs the row it landed on.
		const close = () =>
			window.setTimeout(() => {
				setPeeking(false);
				setOpen(false);
			}, 0);
		window.addEventListener("drop", close, true);
		window.addEventListener("dragend", close, true);
		return () => {
			window.removeEventListener("drop", close, true);
			window.removeEventListener("dragend", close, true);
		};
	}, [peeking]);

	return (
		<Popover.Root open={open} onOpenChange={setOpen}>
			<Popover.Trigger asChild>
				<button
					type="button"
					data-nav-item=""
					aria-label={t("More")}
					aria-describedby={waiting > 0 ? waitingId : undefined}
					className={RAIL_STRIP_ITEM_CLASS}
					onDragEnter={(event) => {
						if (open || !event.dataTransfer.types.includes(MESSAGE_DRAG_MIME)) return;
						setPeeking(true);
						setOpen(true);
					}}
				>
					<MoreHorizontal aria-hidden="true" size={RAIL_STRIP_ICON_SIZE} />
					<span className="rail-strip-label">{t("More")}</span>
					{waiting > 0 && (
						<>
							<span aria-hidden="true" className="rail-strip-count">
								{railBadgeLabel(waiting)}
							</span>
							<span id={waitingId} className="sr-only">
								{t("{count} waiting", { count: waiting })}
							</span>
						</>
					)}
				</button>
			</Popover.Trigger>
			<Popover.Portal>
				<Popover.Content
					side={rtl ? "left" : "right"}
					align="start"
					sideOffset={12}
					collisionPadding={12}
					aria-label={t("More")}
					className="rail-flyout"
					onOpenAutoFocus={(event) => {
						if (peeking) event.preventDefault();
					}}
					// A link to the page already open changes no route, so the press itself closes the panel.
					onClick={(event) => {
						if ((event.target as Element).closest("a[href], [data-rail-mailbox]")) setOpen(false);
					}}
				>
					<nav aria-label={t("More")} data-rail="full">
						<div data-rail-ink="">
							<ExpandedMenu>{children}</ExpandedMenu>
						</div>
					</nav>
				</Popover.Content>
			</Popover.Portal>
		</Popover.Root>
	);
}
