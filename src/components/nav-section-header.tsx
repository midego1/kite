"use client";

import { useEffect, useId, useState, type ReactNode } from "react";
import { ChevronDown } from "lucide-react";
import { cn } from "@/lib/utils";
import { useStoredState } from "@/hooks/use-stored-state";
import { useT } from "@/lib/i18n/use-t";
import { MESSAGE_DRAG_MIME } from "@/lib/messages/drag-utils";

/**
 * Open/closed state of a menu section, remembered in localStorage. `peek` shows a folded section for as long as a drag
 * lasts, without changing what is remembered.
 */
export function useSectionOpen(storageKey: string, initially = true): [boolean, () => void, () => void] {
	const [stored, setStored] = useStoredState(storageKey, initially);
	const [peeking, setPeeking] = useState(false);
	const open = stored || peeking;

	useEffect(() => {
		if (!peeking) return;
		// After the drop's own handler, which needs the folder it landed on still listed.
		const fold = () => window.setTimeout(() => setPeeking(false), 0);
		window.addEventListener("drop", fold, true);
		window.addEventListener("dragend", fold, true);
		return () => {
			window.removeEventListener("drop", fold, true);
			window.removeEventListener("dragend", fold, true);
		};
	}, [peeking]);

	function toggle() {
		setPeeking(false);
		setStored(!open);
	}
	return [open, toggle, () => setPeeking(true)];
}

/** The name of a section that does not fold, with what belongs beside it. */
export function NavSectionLabel({ label, children }: { label: string; children?: ReactNode }) {
	return (
		<div data-nav-section="" className="mt-3 flex h-7 shrink-0 items-center justify-between ps-6 pe-4">
			<p data-nav-section-label="" className="text-xs font-medium text-neutral-500 max-md:text-sm">
				{label}
			</p>
			{children}
		</div>
	);
}

export function NavSectionHeader({
	label,
	open,
	onToggle,
	onDragPeek,
	count = 0,
	children,
}: {
	label: string;
	open: boolean;
	onToggle: () => void;
	/** Dragged mail unfolds the section for the drag, so what is inside can still be dropped on. */
	onDragPeek?: () => void;
	/** What waits inside, shown only while the section is folded. */
	count?: number;
	children?: ReactNode;
}) {
	const t = useT();
	// Beside the button, not in its name: "More" stays "More" whatever waits in it.
	const waitingId = useId();
	const waiting = !open && count > 0;
	return (
		<div data-nav-section="" className="mt-3 flex h-7 shrink-0 items-center justify-between ps-6 pe-4">
			<button
				type="button"
				data-nav-section-label=""
				onClick={onToggle}
				onDragEnter={(event) => {
					if (!open && event.dataTransfer.types.includes(MESSAGE_DRAG_MIME)) onDragPeek?.();
				}}
				aria-expanded={open}
				aria-label={label}
				aria-describedby={waiting ? waitingId : undefined}
				className="flex items-center gap-1 text-xs font-medium text-neutral-500 hover:text-neutral-900 max-md:text-sm"
			>
				{label}
				<ChevronDown className={cn("h-3.5 w-3.5 transition-transform", !open && "-rotate-90")} />
				{waiting && (
					<span aria-hidden="true" className="ms-1 tabular-nums">
						{count > 99 ? "99+" : count}
					</span>
				)}
			</button>
			{waiting && (
				<span id={waitingId} className="sr-only">
					{t("{count} waiting", { count })}
				</span>
			)}
			{children}
		</div>
	);
}
