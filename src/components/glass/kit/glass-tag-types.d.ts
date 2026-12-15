import type { HTMLAttributes } from "react";

export type GlassSwatchProps = {
	/** A CSS colour. */
	color: string;
	className?: string;
};

export type GlassTagProps = HTMLAttributes<HTMLSpanElement> & {
	color: string;
	/** Words read aloud before the name, such as "Mailbox:". */
	prefix?: string;
	nameClassName?: string;
	"data-testid"?: string;
	"data-label-variant"?: string;
};
