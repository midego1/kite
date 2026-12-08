"use client";

import { forwardRef } from "react";
import { GlassIconButton } from "@/components/glass/kit/glass-button";
import { cn } from "@/lib/utils";
import type { ComposeToolButtonProps } from "./compose-tool-button-types";

const CLASSIC =
	"rounded-md p-1.5 text-neutral-500 hover:bg-neutral-100 hover:text-neutral-900 disabled:pointer-events-none disabled:opacity-50";

/**
 * One icon button of the composer's toolbar: the glass kit's in the glass design (a pressed or open one is marked by
 * glass-compose.css), the classic button otherwise. Without a `label` the children name it.
 */
export const ComposeToolButton = forwardRef<HTMLButtonElement, ComposeToolButtonProps>(function ComposeToolButton(
	{ glass, label, classicClassName, className, ...props },
	ref,
) {
	if (glass && label) return <GlassIconButton {...props} ref={ref} label={label} className={className} />;
	return (
		<button
			{...props}
			ref={ref}
			type="button"
			aria-label={label}
			className={cn(glass ? "glass-tool" : [CLASSIC, classicClassName], className)}
		/>
	);
});
