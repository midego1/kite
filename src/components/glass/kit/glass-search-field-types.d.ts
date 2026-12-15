import type { HTMLAttributes, InputHTMLAttributes, ReactNode } from "react";

export type GlassSearchFieldProps = Omit<InputHTMLAttributes<HTMLInputElement>, "value" | "type" | "children"> & {
	value: string;
	onClear: () => void;
	/** The name of the clear button. */
	clearLabel: string;
	/** The key that focuses the field, shown as a key cap. Leave it out where the screen binds none. */
	shortcutKey?: string;
	/** Controls that belong to the search, shown before the clear button while there is text. */
	extra?: ReactNode;
	children?: ReactNode;
	/** Attributes of the box around the field. */
	containerProps?: HTMLAttributes<HTMLDivElement> & { [key: `data-${string}`]: string };
};
