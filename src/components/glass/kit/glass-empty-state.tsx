import clsx from "clsx";
import type { GlassEmptyStateProps } from "./glass-empty-state-types";

/** What a list with nothing in it says: a heading, one sentence and, where there is a way on, a button. */
export function GlassEmptyState({ title, children, actions, className }: GlassEmptyStateProps) {
	return (
		<div className={clsx("glass-empty", className)}>
			<h2>{title}</h2>
			{children && <p>{children}</p>}
			{actions && <div className="glass-empty-actions">{actions}</div>}
		</div>
	);
}
