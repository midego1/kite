import clsx from "clsx";
import { forwardRef } from "react";
import type { GlassToolbarProps } from "./glass-toolbar-types";

/** The bar at the top of a sheet: 3.5rem high, its controls in a row. `divided` draws a hairline under it. */
export const GlassToolbar = forwardRef<HTMLDivElement, GlassToolbarProps>(function GlassToolbar(
	{ divided, className, ...props },
	ref,
) {
	return <div {...props} ref={ref} data-divided={divided || undefined} className={clsx("glass-toolbar", className)} />;
});
