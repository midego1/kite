import clsx from "clsx";
import type { HTMLAttributes } from "react";

/** A key cap: the name of a keyboard key, such as `/` or `Enter`. */
export function GlassKey({ className, ...props }: HTMLAttributes<HTMLElement>) {
	return <kbd {...props} className={clsx("glass-key", className)} />;
}
