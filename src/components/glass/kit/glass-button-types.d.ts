import type { ButtonHTMLAttributes } from "react";

/** Never a submit button: a form's submit is the app's `Button`, which waits for the page to be interactive. */
export type GlassButtonProps = Omit<ButtonHTMLAttributes<HTMLButtonElement>, "type"> & {
	variant?: "default" | "primary" | "quiet";
};

export type GlassIconButtonProps = Omit<ButtonHTMLAttributes<HTMLButtonElement>, "aria-label" | "type"> & {
	/** The button's name, read aloud. */
	label: string;
	variant?: "quiet" | "primary";
};
