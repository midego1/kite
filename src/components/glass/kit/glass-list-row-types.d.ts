import type { ReactNode } from "react";

export type GlassListRowProps = {
	/** A mark at the start of the row: a dot, an icon, a swatch. */
	lead?: ReactNode;
	title: ReactNode;
	/** The second line. */
	text?: ReactNode;
	/** At the end of the first line: a time, a size. */
	meta?: ReactNode;
	/** At the end of the second line: a tag, a count. */
	aside?: ReactNode;
	/** A control of its own after the row's main area, such as a star or a menu. */
	trailing?: ReactNode;
	/** The row is ticked. */
	selected?: boolean;
	/** The row is the one on show beside the list. */
	open?: boolean;
	/** Makes the main area a link. */
	href?: string;
	/** Makes the main area a button, where there is no `href`. */
	onClick?: () => void;
	className?: string;
};
