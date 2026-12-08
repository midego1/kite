import type { ButtonHTMLAttributes } from "react";

export type ComposeToolButtonProps = Omit<ButtonHTMLAttributes<HTMLButtonElement>, "aria-label" | "type"> & {
	glass: boolean;
	/** The button's name; leave it out when hidden text inside names it. */
	label?: string;
	/** Classes of the classic design only, such as its pressed or colour state. */
	classicClassName?: string;
};
