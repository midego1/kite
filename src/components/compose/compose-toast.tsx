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
	actions?: { label: string; run: () => void; disabled?: boolean }[];
	className?: string;
};

export function ToastCard({ toast, actions, className }: ToastCardProps) {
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
			{!!actions?.length && (
				// Together, so that two buttons go under the words side by side and not one of them alone.
				<div className="flex flex-wrap items-center justify-end gap-4">
					{actions.map(({ label, run, disabled }, index) => (
						<button key={index} type="button" className={TOAST_ACTION_CLASS} onClick={run} disabled={disabled}>
							{label}
						</button>
					))}
				</div>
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

export type LastingNotice = {
	message: string;
	/** What else can be done about it; the notice goes when one of them has settled it. */
	actions?: { label: string; run: () => Promise<unknown> | void }[];
	/** The notice stays while this works: how long it takes says when a try has failed. */
	retry?: () => Promise<unknown> | void;
	dismiss?: () => void;
};

/**
 * One notice and its button. A try that fails leaves the notice as it was, so it says itself that one is under way and
 * how many have failed, which a screen reader hears too.
 */
function LastingNoticeCard({ notice, onAction }: { notice: LastingNotice; onAction: () => void }) {
	const t = useT();
	const [trying, setTrying] = useState(false);
	const [failed, setFailed] = useState(0);
	const { message, retry, dismiss, actions } = notice;
	const [acting, setActing] = useState(false);

	async function act(run: () => Promise<unknown> | void) {
		onAction();
		setActing(true);
		await run();
		setActing(false);
	}

	async function tryAgain() {
		onAction();
		setTrying(true);
		await retry?.();
		// A try that worked has taken the notice, and this count with it.
		setTrying(false);
		setFailed((count) => count + 1);
	}

	const tried =
		retry && failed > 0
			? t("{count, plural, one {Tried again, without success.} other {Tried again # times, without success.}}", {
					count: failed,
				})
			: null;
	const close = () => {
		onAction();
		dismiss?.();
	};
	return (
		<ToastCard
			toast={{ type: "error", message: tried ? `${message} ${tried}` : message }}
			actions={
				actions?.map(({ label, run }) => ({ label, run: () => void act(run), disabled: acting })) ??
				(retry
					? [{ label: trying ? t("Trying…") : t("Try again"), run: () => void tryAgain(), disabled: trying }]
					: dismiss && [{ label: t("Dismiss"), run: close }])
			}
			// Two buttons go under the words where they do not fit beside them.
			className={cn("mx-4 my-2 shrink-0", actions && "flex-wrap justify-end [&>span]:basis-56")}
		/>
	);
}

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
	/** Before an action: its button may go with the notice, and the focus has to stay in the composer. */
	onAction: () => void;
}) {
	return notices.map(
		(notice, index) => notice && <LastingNoticeCard key={index} notice={notice} onAction={onAction} />,
	);
}
