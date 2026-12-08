import type { ButtonHTMLAttributes } from "react";

export type GlassButtonProps = ButtonHTMLAttributes<HTMLButtonElement> & {
	variant?: "default" | "primary" | "quiet";
};

export type GlassIconButtonProps = Omit<ButtonHTMLAttributes<HTMLButtonElement>, "aria-label"> & {
	/** The button's name, read aloud. */
	label: string;
	variant?: "quiet" | "primary";
};
