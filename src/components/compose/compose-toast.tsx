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

type ToastCardProps = {
	toast: NonNullable<ComposeToastState>;
	action?: { label: string; run: () => void };
	className?: string;
};

function ToastCard({ toast, action, className }: ToastCardProps) {
	return (
		<div
			role={toast.type === "error" ? "alert" : "status"}
			className={cn(
				TOAST_SURFACE_CLASS,
				"flex items-center gap-4 font-medium",
				toast.type === "success" ? "border-green-600" : "border-red-600",
				className,
			)}
		>
			<span className="min-w-0 flex-1">{toast.message}</span>
			{action && (
				<button type="button" className={TOAST_ACTION_CLASS} onClick={action.run}>
					{action.label}
				</button>
			)}
		</div>
	);
}

export function ComposeToast({ toast }: { toast: ComposeToastState }) {
	if (!toast) return null;
	return (
		<InSendStack>
			<ToastCard toast={toast} className="pointer-events-auto max-w-full" />
		</InSendStack>
	);
}

type LastingNotice = { message: string; retry?: () => void };

/**
 * What holds until it is over: the draft was not loaded, or is not saved, or quotes a mail without its formatting. It
 * stands in the composer, under its header, and not in the corner: there it would cover a phone's header, and its Close
 * button, for as long as it lasts.
 */
export function ComposeLastingNotices({
	notices,
	onAction,
}: {
	notices: (LastingNotice | null)[];
	/** Before a Try again: its button may go with the notice, and the focus has to stay in the composer. */
	onAction: () => void;
}) {
	const t = useT();
	return notices.map((notice, index) => {
		if (!notice) return null;
		const { message, retry } = notice;
		const run = () => {
			onAction();
			retry?.();
		};
		return (
			<ToastCard
				key={index}
				toast={{ type: "error", message }}
				action={retry && { label: t("Try again"), run }}
				className="mx-4 my-2 shrink-0"
			/>
		);
	});
}
