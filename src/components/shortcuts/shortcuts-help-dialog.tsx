"use client";

import React, { useId, useRef } from "react";
import { X, Keyboard } from "lucide-react";
import type { ShortcutHint } from "./types";
import { ReadMarkLegend } from "./read-mark-legend";
import { GlassKey } from "@/components/glass/kit/glass-key";
import { useDialogFocus } from "@/components/use-dialog-focus";
import { cn } from "@/lib/utils";

interface ShortcutsHelpDialogProps {
	isOpen: boolean;
	onClose: () => void;
	shortcuts: ShortcutHint[];
	/** The glass design adds the read marks beside the keys. */
	glass?: boolean;
}

const KEY_SYMBOLS: Record<string, string> = { ArrowDown: "↓", ArrowUp: "↑", ArrowLeft: "←", ArrowRight: "→" };

export function ShortcutsHelpDialog({ isOpen, onClose, shortcuts, glass }: ShortcutsHelpDialogProps) {
	if (!isOpen) return null;
	return <ShortcutsHelpDialogContent onClose={onClose} shortcuts={shortcuts} glass={glass} />;
}

function ShortcutsHelpDialogContent({ onClose, shortcuts, glass }: Omit<ShortcutsHelpDialogProps, "isOpen">) {
	const dialogRef = useRef<HTMLDivElement>(null);
	const closeRef = useRef<HTMLButtonElement>(null);
	const titleId = useId();
	useDialogFocus(dialogRef, closeRef);

	const grouped = shortcuts.reduce(
		(acc, item) => {
			if (!acc[item.category]) acc[item.category] = [];
			acc[item.category].push(item);
			return acc;
		},
		{} as Record<string, ShortcutHint[]>,
	);

	const formatKey = (shortcut: ShortcutHint) => {
		const parts: string[] = [];
		if (shortcut.modifiers) {
			shortcut.modifiers.forEach((m) => {
				if (m === "ctrl") parts.push("Ctrl");
				if (m === "meta") parts.push("⌘");
				if (m === "alt") parts.push("Alt");
				if (m === "shift") parts.push("Shift");
			});
		}
		parts.push(KEY_SYMBOLS[shortcut.key] ?? shortcut.key.toUpperCase());
		return parts.join(" + ");
	};

	/** The kit's key cap in the glass design, the classic one otherwise. */
	const keyCap = (label: string, classicClassName: string) =>
		glass ? <GlassKey className="shrink-0">{label}</GlassKey> : <kbd className={classicClassName}>{label}</kbd>;

	const categories = Object.entries(grouped).map(([category, items]) => (
		<div key={category} className="space-y-3">
			<h3 className="text-xs font-semibold uppercase tracking-wider text-neutral-500 border-b border-neutral-100 pb-1.5">
				{category}
			</h3>
			<div className="space-y-2">
				{items.map((item, idx) => (
					<div key={idx} className="flex items-center justify-between gap-3 text-sm">
						<span className="text-neutral-700">{item.label}</span>
						{keyCap(
							formatKey(item),
							"shrink-0 px-2 py-0.5 text-xs font-mono font-medium text-neutral-600 bg-neutral-100 border border-neutral-200 rounded-md shadow-2xs",
						)}
					</div>
				))}
			</div>
		</div>
	));

	return (
		<div
			data-help-backdrop=""
			className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-neutral-900/40 backdrop-blur-xs animate-in fade-in duration-100"
		>
			<div className="fixed inset-0" onClick={onClose} aria-hidden="true" />
			<div
				ref={dialogRef}
				role="dialog"
				aria-modal="true"
				aria-labelledby={titleId}
				data-help-dialog=""
				onKeyDown={(event) => {
					if (event.key !== "Escape" && event.key !== "?") return;
					event.stopPropagation();
					onClose();
				}}
				className="relative w-full max-w-2xl bg-white border border-neutral-200 rounded-xl shadow-lg overflow-hidden flex flex-col z-10 max-h-[85vh]"
			>
				{/* Header */}
				<div className="flex items-center justify-between px-6 py-4 border-b border-neutral-100">
					<div className="flex items-center gap-2.5">
						<div className="p-1.5 bg-blue-50 text-blue-600 rounded-lg">
							<Keyboard className="w-5 h-5" />
						</div>
						<div>
							<h2 id={titleId} className="text-base font-semibold text-neutral-900">
								Keyboard Shortcuts
							</h2>
							<p className="text-xs text-neutral-500">Superhuman &amp; Gmail style quick keys</p>
						</div>
					</div>
					<button
						ref={closeRef}
						type="button"
						onClick={onClose}
						aria-label="Close keyboard shortcuts"
						className="text-neutral-500 hover:text-neutral-700 p-1.5 rounded-lg hover:bg-neutral-100 transition-colors"
					>
						<X className="w-5 h-5" aria-hidden="true" />
					</button>
				</div>

				{/* Categories */}
				<div
					className={cn(
						"overflow-y-auto p-6 grid grid-cols-1 gap-6",
						glass ? "md:grid-cols-[3fr_2fr]" : "md:grid-cols-2",
					)}
				>
					{glass ? <div className="space-y-6">{categories}</div> : categories}
					{glass && <ReadMarkLegend />}
				</div>

				{/* Footer */}
				<div className="px-6 py-3 bg-neutral-50 border-t border-neutral-100 flex items-center justify-between text-xs text-neutral-500">
					<span>Press {keyCap("?", "px-1.5 py-0.5 bg-neutral-200 text-neutral-700 rounded font-mono")} to toggle</span>
					<span>Press {keyCap("ESC", "px-1.5 py-0.5 bg-neutral-200 text-neutral-700 rounded font-mono")} to close</span>
				</div>
			</div>
		</div>
	);
}
