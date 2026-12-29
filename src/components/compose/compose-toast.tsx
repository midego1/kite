import { useEffect, useState } from "react";
import { TOAST_ACTION_CLASS, TOAST_SURFACE_CLASS } from "@/components/ui/toast-styles";
import { useT } from "@/lib/i18n/use-t";
import { cn } from "@/lib/utils";
import { InSendStack } from "./send-stack";

export type ComposeToastState = { type: "success" | "error"; message: string } | null;

/** How long whoever shows one keeps it. */
export const COMPOSE_TOAST_MS = 3_200;

/** The composer's passing notice, gone after `COMPOSE_TOAST_MS`. */
export function useComposeToast() {
	const [toast, setToast] = useState<ComposeToastState>(null);
	useEffect(() => {
		if (!toast) return;
		const timer = setTimeout(() => setToast(null), COMPOSE_TOAST_MS);
		return () => clearTimeout(timer);
	}, [toast]);
	return [toast, setToast] as const;
}

export function ComposeToast({
	toast,
	action,
}: {
	toast: ComposeToastState;
	action?: { label: string; run: () => void };
}) {
	if (!toast) return null;
	return (
		<InSendStack>
			<div
				role={toast.type === "error" ? "alert" : "status"}
				className={cn(
					TOAST_SURFACE_CLASS,
					"pointer-events-auto flex max-w-full items-center gap-4 font-medium",
					toast.type === "success" ? "border-green-600" : "border-red-600",
				)}
			>
				<span>{toast.message}</span>
				{action && (
					<button type="button" className={TOAST_ACTION_CLASS} onClick={action.run}>
						{action.label}
					</button>
				)}
			</div>
		</InSendStack>
	);
}

/** What the composer has to say: what holds until it is over (a draft not loaded, or not saved) above what passes. */
export function ComposeNotices({
	toast,
	unsaved,
	load,
}: {
	toast: ComposeToastState;
	/** Why the draft does not hold what the composer shows, until a save works. */
	unsaved: string | null;
	load: { failure: string | null; retry: () => void };
}) {
	const t = useT();
	return (
		<>
			{load.failure && (
				<ComposeToast
					toast={{ type: "error", message: load.failure }}
					action={{ label: t("Try again"), run: load.retry }}
				/>
			)}
			{unsaved && <ComposeToast toast={{ type: "error", message: unsaved }} />}
			<ComposeToast toast={toast} />
		</>
	);
}
