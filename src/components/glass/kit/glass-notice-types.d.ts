import type { ComponentType, ReactNode } from "react";

export type GlassNoticeProps = {
	/** `warn` is the warning wash; `neutral` the quiet one. */
	tone?: "neutral" | "warn";
	icon: ComponentType<{ className?: string; "aria-hidden"?: "true" }>;
	/** The bold words the sentence begins with. */
	term: ReactNode;
	children?: ReactNode;
	actions?: ReactNode;
	role?: "region" | "status";
	"aria-label"?: string;
	"data-testid"?: string;
	"data-sender-auth-warning"?: boolean;
};
