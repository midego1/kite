import type { ReactNode } from "react";

export type GlassEmptyStateProps = {
	title: ReactNode;
	children?: ReactNode;
	actions?: ReactNode;
	className?: string;
};
