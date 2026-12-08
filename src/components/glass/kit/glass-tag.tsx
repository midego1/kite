import clsx from "clsx";
import type { CSSProperties } from "react";
import type { GlassSwatchProps, GlassTagProps } from "./glass-tag-types";

/**
 * A small square of a colour someone picked, mixed towards black or white by the theme so it holds on glass. The
 * colour alone never carries meaning: put the name beside it, or in text that is read aloud.
 */
export function GlassSwatch({ color, className }: GlassSwatchProps) {
	return (
		<span
			aria-hidden="true"
			data-label-dot={color}
			className={clsx("glass-swatch", className)}
			style={{ "--label": color } as CSSProperties}
		/>
	);
}

/** A swatch and a name: which mailbox, label or folder something belongs to. `prefix` is read aloud only. */
export function GlassTag({ color, prefix, children, className, nameClassName, ...props }: GlassTagProps) {
	return (
		<span {...props} className={clsx("glass-tag", className)}>
			<GlassSwatch color={color} />
			<span className={clsx("glass-tag-name", nameClassName)}>
				{prefix && <span className="sr-only">{prefix} </span>}
				{children}
			</span>
		</span>
	);
}
