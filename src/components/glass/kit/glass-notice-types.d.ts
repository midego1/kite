import type { ComponentType, FocusEventHandler, ReactNode } from "react";

export type GlassNoticeProps = {
	/** `warn` is the warning wash (red), `caution` the amber one, `neutral` the quiet one. */
	tone?: "neutral" | "caution" | "warn";
	icon: ComponentType<{ className?: string; "aria-hidden"?: "true" }>;
	/** The bold words the sentence begins with. */
	term: ReactNode;
	children?: ReactNode;
	actions?: ReactNode;
	/** More under the text, over the full width; `null` still lays the notice out so the actions can wrap. */
	fold?: ReactNode;
	id?: string;
	onFocus?: FocusEventHandler<HTMLDivElement>;
	onBlur?: FocusEventHandler<HTMLDivElement>;
	role?: "region" | "status" | "alert";
	"aria-label"?: string;
	"data-testid"?: string;
	"data-reader-notice"?: string;
	"data-notice-tone"?: string;
	"data-sender-auth-warning"?: boolean;
	"data-suggestion-block"?: string;
	"data-suggestion-id"?: string;
};
