import toast from "react-hot-toast";
import { TOAST_ACTION_CLASS } from "@/components/ui/toast-styles";

/** Says what went wrong with an add once its dialog is closed, and stays until it is dismissed. */
export function showAddProblemToast(message: string) {
	toast.error(
		(current) => (
			<span className="flex items-center gap-4 text-sm">
				<span className="min-w-0 [overflow-wrap:anywhere]">{message}</span>
				<button type="button" className={TOAST_ACTION_CLASS} onClick={() => toast.dismiss(current.id)}>
					Dismiss
				</button>
			</span>
		),
		{ duration: Infinity, ariaProps: { role: "alert", "aria-live": "assertive" } },
	);
}
