import { AlertTriangle } from "lucide-react";
import toast from "react-hot-toast";
import { TOAST_ACTION_CLASS } from "@/components/ui/toast-styles";

/**
 * Says what somebody has to look after once the dialog or form is done, and stays until it is dismissed. `warning` is
 * for work that succeeded and left something to do.
 */
export function showLastingProblem(message: string, { warning = false }: { warning?: boolean } = {}) {
	toast.error(
		(current) => (
			<span className="flex items-center gap-4 text-sm">
				<span className="max-h-[60vh] min-w-0 overflow-y-auto whitespace-pre-line [overflow-wrap:anywhere]">
					{message}
				</span>
				<button type="button" className={TOAST_ACTION_CLASS} onClick={() => toast.dismiss(current.id)}>
					Dismiss
				</button>
			</span>
		),
		{
			duration: Infinity,
			...(warning ? { icon: <AlertTriangle className="h-5 w-5 shrink-0 text-amber-500" aria-hidden="true" /> } : {}),
			ariaProps: { role: "alert", "aria-live": "assertive" },
		},
	);
}
