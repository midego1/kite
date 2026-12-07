"use client";

// Ported from the shadcn/ui new-york Sheet (MIT, see NOTICE): a Radix Dialog that slides in from an edge,
// restyled with Kite's palette and the dialog animations in globals.css.
import * as SheetPrimitive from "@radix-ui/react-dialog";
import { X } from "lucide-react";
import * as React from "react";
import { cn } from "@/lib/utils";
import { useReturnFocus } from "./use-return-focus";

export const Sheet = SheetPrimitive.Root;
export const SheetTitle = SheetPrimitive.Title;

export function SheetContent({
	side = "start",
	className,
	children,
	closeLabel = "Close",
	portal = true,
	returnFocusTo,
	afterReturnFocus,
	...props
}: React.ComponentPropsWithoutRef<typeof SheetPrimitive.Content> & {
	/** The edge it slides in from, along the reading direction. */
	side?: "start" | "end";
	closeLabel?: string;
	/** Off keeps the sheet where it is rendered in the DOM instead of moving it to the end of `body`. */
	portal?: boolean;
	/** The element focus returns to on close, for a sheet opened by a button outside its Root. */
	returnFocusTo?: () => HTMLElement | null;
	/** Runs once the sheet has closed and focus is back. */
	afterReturnFocus?: () => void;
}) {
	const Container = portal ? SheetPrimitive.Portal : React.Fragment;
	const returnFocus = useReturnFocus(returnFocusTo);
	return (
		<Container>
			<SheetPrimitive.Overlay data-sheet-overlay="" className="dialog-overlay fixed inset-0 z-[100] bg-black/40" />
			<SheetPrimitive.Content
				data-side={side}
				className={cn(
					"sheet-content fixed inset-y-0 z-[110] flex w-[min(85vw,300px)] flex-col bg-white shadow-xl focus:outline-none",
					side === "start" ? "start-0" : "end-0",
					className,
				)}
				{...returnFocus}
				onCloseAutoFocus={(event) => {
					returnFocus.onCloseAutoFocus(event);
					afterReturnFocus?.();
				}}
				{...props}
			>
				{children}
				<SheetPrimitive.Close
					data-sheet-close=""
					className="absolute end-3 top-3 flex items-center justify-center rounded-full p-1.5 text-neutral-500 hover:bg-neutral-100 hover:text-neutral-900 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-600 pointer-coarse:end-2 pointer-coarse:top-2 pointer-coarse:h-11 pointer-coarse:w-11"
				>
					<X className="h-4 w-4" />
					<span className="sr-only">{closeLabel}</span>
				</SheetPrimitive.Close>
			</SheetPrimitive.Content>
		</Container>
	);
}
