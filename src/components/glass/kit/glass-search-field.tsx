import clsx from "clsx";
import { forwardRef } from "react";
import { GlassIcon } from "./glass-icon";
import { GlassKey } from "./glass-key";
import type { GlassSearchFieldProps } from "./glass-search-field-types";

/**
 * The search field of a glass screen: a magnifier, the input, a key cap while it is empty and not focused, and a
 * clear button while it holds text. It does no searching and keeps no state; the screen owns the value. `extra` goes
 * before the clear button while there is text, and `children` (a result list) is placed under the field.
 */
export const GlassSearchField = forwardRef<HTMLInputElement, GlassSearchFieldProps>(function GlassSearchField(
	{ value, onClear, clearLabel, shortcutKey, extra, children, className, containerProps, ...input },
	ref,
) {
	return (
		<div {...containerProps} className={clsx("glass-search", className)}>
			<GlassIcon name="search" className="glass-search-icon" />
			<input
				{...input}
				ref={ref}
				type="text"
				dir={input.dir ?? "auto"}
				autoComplete="off"
				spellCheck={false}
				value={value}
				aria-label={input["aria-label"] ?? input.placeholder}
				className="glass-search-input"
			/>
			{value ? (
				<span className="glass-search-end">
					{extra}
					<button
						type="button"
						className="glass-search-clear"
						aria-label={clearLabel}
						// Keeps the focus in the field.
						onMouseDown={(event) => event.preventDefault()}
						onClick={onClear}
					>
						<GlassIcon name="close" size={1} />
					</button>
				</span>
			) : shortcutKey ? (
				<GlassKey aria-hidden="true" className="glass-search-key">
					{shortcutKey}
				</GlassKey>
			) : null}
			{children}
		</div>
	);
});
