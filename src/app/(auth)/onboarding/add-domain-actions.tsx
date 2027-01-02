import { CatchAllNotice, MxRecordsNotice } from "@/components/domain-conflict-notices";
import { Button } from "@/components/ui/button";
import type { CatchAllConflict } from "@/lib/domains/catch-all-types";
import type { MxRecordView } from "@/lib/domains/mx-conflict-types";

/** "Add domain", or the question that has to be answered first with the button that agrees to it. */
export function AddDomainActions({
	mxRecords,
	catchAll,
	changed,
	loading,
	disabled,
	onAdd,
}: {
	mxRecords: MxRecordView[] | null;
	catchAll: CatchAllConflict | null;
	changed: boolean;
	loading: boolean;
	disabled: boolean;
	onAdd: () => void;
}) {
	const button = (label: string, busy: string, off = loading) => (
		<Button onClick={onAdd} disabled={off} className="h-10 w-full [@media(pointer:coarse)]:h-11">
			{loading ? busy : label}
		</Button>
	);
	if (catchAll)
		return (
			<CatchAllNotice conflict={catchAll} changed={changed}>
				{button("Replace catch-all and continue", "Replacing catch-all...")}
			</CatchAllNotice>
		);
	if (mxRecords)
		return (
			<MxRecordsNotice records={mxRecords} changed={changed}>
				{button("Delete MX records and continue", "Replacing MX records...")}
			</MxRecordsNotice>
		);
	return button("Add domain", "Adding...", disabled || loading);
}
