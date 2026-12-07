import type { HTMLAttributes } from "react";

/**
 * How near a sheet is to the viewer, which is how opaque it is and what it does with the sky behind it (`glass.css`):
 * `far` is the smoked rail, `middle` the frosted list, `near` the bright reader, `clear` the reader with nothing in
 * it and `float` what lies above the others.
 */
export type GlassDepth = "far" | "middle" | "near" | "clear" | "float";

export interface GlassSheetProps extends HTMLAttributes<HTMLElement> {
	depth: GlassDepth;
	as?: "div" | "aside" | "section" | "header";
	/** False keeps this element classic in the glass design too, for a pane that lies on another sheet. */
	enabled?: boolean;
	/** Classes of the element when it is not a sheet: the classic look. */
	classicClassName?: string;
	/** Classes only the sheet gets. */
	glassClassName?: string;
}
