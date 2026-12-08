import clsx from "clsx";
import type { HTMLAttributes } from "react";
import { PublicSky } from "./public-sky";
import "./public-glass.css";

/**
 * The frame of a public page (booking, a shared file, not found): the glass design's sky, with its tokens and sheets
 * available to the content whatever the visitor's inbox design. Put the content on a `data-glass-sheet`. A sheet wider
 * than 576px says its width as `column`, so the kite does not slip under its edge.
 */
export function PublicGlassPage({
	className,
	children,
	column,
	...props
}: HTMLAttributes<HTMLDivElement> & { column?: number }) {
	return (
		<div {...props} data-glass-scope="" className={clsx("public-glass", className)}>
			<PublicSky layout="page" column={column} />
			{children}
		</div>
	);
}
