"use client";

import type { GlassNoticeProps } from "./glass-notice-types";

/**
 * A notice above the messages of the glass reader: an icon, one sentence that begins with a bold term, and the
 * actions at the end of the line, under the text when the reader is narrow (`glass-reader.css`).
 */
export function GlassNotice({ tone = "neutral", icon: Icon, term, children, actions, ...props }: GlassNoticeProps) {
	return (
		<div {...props} className="glass-notice" data-glass-notice={tone}>
			<Icon className="glass-notice-icon" aria-hidden="true" />
			<div className="glass-notice-text">
				<strong>{term}</strong> {children}
			</div>
			{actions && <div className="glass-notice-actions">{actions}</div>}
		</div>
	);
}
