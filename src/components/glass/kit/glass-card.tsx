import clsx from "clsx";
import type { HTMLAttributes } from "react";

/** A card that floats on clear glass or the sky: a hint, a small piece of status. */
export function GlassCard({ className, ...props }: HTMLAttributes<HTMLDivElement>) {
	return <div {...props} className={clsx("glass-card", className)} />;
}
