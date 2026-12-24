import { TOAST_SURFACE_CLASS } from "@/components/ui/toast-styles";
import { cn } from "@/lib/utils";
import { InSendStack } from "./send-stack";

export type ComposeToastState = { type: "success" | "error"; message: string } | null;

/** How long whoever shows one keeps it. */
export const COMPOSE_TOAST_MS = 3_200;

export function ComposeToast({ toast }: { toast: ComposeToastState }) {
	if (!toast) return null;
	return (
		<InSendStack>
			<div
				role={toast.type === "error" ? "alert" : "status"}
				className={cn(
					TOAST_SURFACE_CLASS,
					"pointer-events-auto max-w-full font-medium",
					toast.type === "success" ? "border-green-600" : "border-red-600",
				)}
			>
				{toast.message}
			</div>
		</InSendStack>
	);
}
