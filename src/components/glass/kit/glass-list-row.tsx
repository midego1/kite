import clsx from "clsx";
import Link from "next/link";
import type { GlassListRowProps } from "./glass-list-row-types";

/**
 * One row of a list on glass: a lead mark, two lines of text, something at the end of each line and a control of its
 * own at the end. The main area is a link with `href`, a button with `onClick`, plain text without either. The
 * inbox's own rows have more in them (`messages/glass-message-row.tsx`) and share the surface, `glass-list-row`.
 */
export function GlassListRow({
	lead,
	title,
	text,
	meta,
	aside,
	trailing,
	selected,
	open,
	href,
	onClick,
	className,
}: GlassListRowProps) {
	const content = (
		<>
			{lead && <span className="glass-row-card-lead">{lead}</span>}
			<span className="glass-row-card-title">{title}</span>
			{meta && <span className="glass-row-card-meta">{meta}</span>}
			{text && <span className="glass-row-card-text">{text}</span>}
			{aside && <span className="glass-row-card-aside">{aside}</span>}
		</>
	);
	const main = href ? (
		<Link href={href} className="glass-row-card-main" aria-current={open ? "true" : undefined}>
			{content}
		</Link>
	) : onClick ? (
		<button type="button" className="glass-row-card-main" aria-current={open ? "true" : undefined} onClick={onClick}>
			{content}
		</button>
	) : (
		<div className="glass-row-card-main">{content}</div>
	);
	return (
		<div
			className={clsx("glass-row-card glass-list-row", className)}
			data-selected={selected || undefined}
			data-open={open || undefined}
		>
			{main}
			{trailing && <span className="glass-row-card-trailing">{trailing}</span>}
		</div>
	);
}
