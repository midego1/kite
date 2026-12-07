"use client";

import { cn } from "@/lib/utils";
import type { GlassSheetProps } from "./glass-sheet-types";
import { useGlassInbox } from "./use-glass-inbox";

/**
 * A pane of the mail views: a sheet of glass over the sky in the glass design, the same element with its classic
 * classes otherwise, so switching never remounts what is inside. The surface itself is CSS on `data-glass-sheet`
 * (`glass.css`): its blur sits on a pseudo-element, so a sheet never becomes the containing block of fixed menus
 * and overlays inside it. A sheet must not be a scroll container, because that pseudo-element would scroll away.
 */
export function GlassSheet({
	depth,
	as: Element = "div",
	enabled = true,
	classicClassName,
	glassClassName,
	className,
	...props
}: GlassSheetProps) {
	const glass = useGlassInbox() && enabled;
	return (
		<Element
			{...props}
			data-glass-sheet={glass ? depth : undefined}
			className={cn(className, glass ? glassClassName : classicClassName)}
		/>
	);
}
