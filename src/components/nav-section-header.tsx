"use client";

import type { ReactNode } from "react";
import { ChevronDown } from "lucide-react";
import { cn } from "@/lib/utils";
import { useStoredState } from "@/hooks/use-stored-state";
import { MESSAGE_DRAG_MIME } from "@/lib/messages/drag-utils";

/** Open/closed state of a menu section, remembered in localStorage. */
export function useSectionOpen(storageKey: string, initially = true): [boolean, () => void] {
	const [open, setOpen] = useStoredState(storageKey, initially);
	function toggle() {
		setOpen(!open);
	}
	return [open, toggle];
}

export function NavSectionHeader({
	label,
	open,
	onToggle,
	count = 0,
	children,
}: {
	label: string;
	open: boolean;
	onToggle: () => void;
	/** What waits inside, shown only while the section is folded. */
	count?: number;
	children?: ReactNode;
}) {
	return (
		<div data-nav-section="" className="mt-3 flex h-7 shrink-0 items-center justify-between ps-6 pe-4">
			<button
				type="button"
				data-nav-section-label=""
				onClick={onToggle}
				// Dragged mail unfolds the section, so its folders can still be dropped on.
				onDragEnter={(event) => {
					if (!open && event.dataTransfer.types.includes(MESSAGE_DRAG_MIME)) onToggle();
				}}
				aria-expanded={open}
				className="flex items-center gap-1 text-xs font-medium text-neutral-500 hover:text-neutral-900 max-md:text-sm"
			>
				{label}
				<ChevronDown className={cn("h-3.5 w-3.5 transition-transform", !open && "-rotate-90")} />
				{!open && count > 0 && <span className="ms-1 tabular-nums">{count > 99 ? "99+" : count}</span>}
			</button>
			{children}
		</div>
	);
}
