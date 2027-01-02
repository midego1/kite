import { CheckCircle2, LoaderCircle } from "lucide-react";
import { CatchAllNotice, MxRecordsNotice, WakingRulesNotice } from "@/components/domain-conflict-notices";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import type { DomainQuestions } from "./use-domain-questions";

/** The account step's check of the domain's MX records, and the questions about what setting it up would replace. */
export function RegisterMxStatus({ questions, disabled }: { questions: DomainQuestions; disabled: boolean }) {
	const { checking, mxRecords, catchAll, changed } = questions;
	if (checking) {
		return (
			<div className="flex items-center gap-3 rounded-lg bg-neutral-50 px-4 py-3 text-sm text-neutral-600">
				<LoaderCircle className="h-4 w-4 animate-spin" />
				Checking existing MX records
			</div>
		);
	}
	if (mxRecords === null) {
		return (
			<Button
				type="button"
				variant="outline"
				className="h-10 w-full [@media(pointer:coarse)]:h-11"
				onClick={questions.retry}
			>
				Check MX records again
			</Button>
		);
	}
	const agree = (label: string, checked: boolean, onChange: (checked: boolean) => void) => (
		<label className="flex cursor-pointer items-center gap-3 text-sm font-medium">
			<Checkbox checked={checked} onChange={(event) => onChange(event.target.checked)} disabled={disabled} />
			{label}
		</label>
	);
	return (
		<>
			{mxRecords.length === 0 ? (
				<div className="flex items-center gap-3 rounded-lg border border-[#22c55e]/25 bg-[#22c55e]/10 text-[#166534] dark:text-[#86c99d] px-4 py-3 text-sm">
					<CheckCircle2 className="h-4 w-4" />
					No existing MX records found
				</div>
			) : (
				<MxRecordsNotice records={mxRecords} changed={changed && !catchAll}>
					{agree("Replace existing MX records", questions.replaceMx, questions.setReplaceMx)}
				</MxRecordsNotice>
			)}
			{questions.wakingRules && <WakingRulesNotice found={questions.wakingRules} />}
			{catchAll && (
				<CatchAllNotice conflict={catchAll} changed={changed}>
					{agree("Replace the existing catch-all", questions.replaceCatchAll, questions.setReplaceCatchAll)}
				</CatchAllNotice>
			)}
		</>
	);
}
