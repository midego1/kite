import clsx from "clsx";
import { GlassIcon } from "./glass-icon";
import type { GlassSegmentedProps } from "./glass-segmented-types";

/**
 * A small row of choices of which one is on, each an icon with its word. The words give way to the icons where the
 * nearest `list` container is narrow, or everywhere with `iconOnly`; they stay readable aloud.
 */
export function GlassSegmented<T extends string>({
	label,
	value,
	options,
	onChange,
	iconOnly,
	className,
}: GlassSegmentedProps<T>) {
	return (
		<div role="group" aria-label={label} className={clsx("glass-segmented", className)}>
			{options.map((option) => {
				const button = (
					<button
						key={option.value}
						type="button"
						className="glass-segment"
						aria-pressed={option.value === value}
						aria-disabled={option.disabled || undefined}
						onClick={() => {
							if (!option.disabled) onChange?.(option.value);
						}}
					>
						{option.icon && <GlassIcon name={option.icon} size={1} />}
						<span className={option.icon ? (iconOnly ? "sr-only" : "glass-segment-label") : undefined}>
							{option.label}
						</span>
					</button>
				);
				return option.wrap ? option.wrap(button) : button;
			})}
		</div>
	);
}
