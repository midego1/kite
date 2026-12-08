import clsx from "clsx";
import { forwardRef } from "react";
import type { GlassButtonProps, GlassIconButtonProps } from "./glass-button-types";

/**
 * A button with words. `primary` is the one main action of a screen, in the kite gradient; `quiet` has no outline
 * until it is pointed at.
 */
export const GlassButton = forwardRef<HTMLButtonElement, GlassButtonProps>(function GlassButton(
	{ variant = "default", type = "button", className, ...props },
	ref,
) {
	return <button {...props} ref={ref} type={type} data-variant={variant} className={clsx("glass-btn", className)} />;
});

/** A square button holding one icon. `label` is its name for assistive technology; the icon itself is decorative. */
export const GlassIconButton = forwardRef<HTMLButtonElement, GlassIconButtonProps>(function GlassIconButton(
	{ label, variant = "quiet", type = "button", className, ...props },
	ref,
) {
	return (
		<button
			{...props}
			ref={ref}
			type={type}
			aria-label={label}
			data-variant={variant}
			className={clsx("glass-tool", className)}
		/>
	);
});
