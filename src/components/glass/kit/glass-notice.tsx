"use client";

import type { GlassNoticeProps } from "./glass-notice-types";

/**
 * A notice: an icon, one sentence that begins with a bold term, and the
 * actions at the end of the line, under the text where the nearest `reader` container is narrow.
 * With `fold`, the actions drop under the text as soon as they would squeeze it, and the fold takes the full width.
 */
export function GlassNotice({
	tone = "neutral",
	icon: Icon,
	term,
	children,
	actions,
	fold,
	...props
}: GlassNoticeProps) {
	const flow = fold !== undefined;
	const text = (
		<div className="glass-notice-text">
			<strong>{term}</strong> {children}
		</div>
	);
	const buttons = actions && <div className="glass-notice-actions">{actions}</div>;
	return (
		<div {...props} className={flow ? "glass-notice reader-notice" : "glass-notice"} data-glass-notice={tone}>
			<Icon className="glass-notice-icon" aria-hidden="true" />
			{flow ? (
				<div className="reader-notice-main">
					{text}
					{buttons}
					{fold}
				</div>
			) : (
				<>
					{text}
					{buttons}
				</>
			)}
		</div>
	);
}
