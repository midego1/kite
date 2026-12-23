import type { ReactElement, ReactNode } from "react";
import type { GlassIconName } from "./glass-icon-types";

export type GlassSegmentedOption<T extends string> = {
	value: T;
	label: ReactNode;
	icon?: GlassIconName;
	/** Shown but not pressable; say why with `wrap` (a tooltip). */
	disabled?: boolean;
	/** Puts something around the button. The element it returns needs the option's value as its key. */
	wrap?: (button: ReactElement) => ReactElement;
};

export type GlassSegmentedProps<T extends string> = {
	/** The group's name, read aloud. */
	label: string;
	value: T;
	options: readonly GlassSegmentedOption<T>[];
	onChange?: (value: T) => void;
	/** Shows the icons alone at every width; give each option a tooltip with `wrap`. */
	iconOnly?: boolean;
	className?: string;
};
