import clsx from "clsx";
import type { HTMLAttributes } from "react";

/** One grey bar of a placeholder while something loads. Hide the whole placeholder from assistive technology. */
export function GlassBone({ className, ...props }: HTMLAttributes<HTMLSpanElement>) {
	return <span {...props} className={clsx("glass-bone", className)} />;
}
