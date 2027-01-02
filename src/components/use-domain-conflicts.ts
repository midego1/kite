import { useState } from "react";
import type { CatchAllConflict, DomainConfirmation, DomainConflictAnswer } from "@/lib/domains/catch-all-types";
import type { MxRecordView } from "@/lib/domains/mx-conflict-types";

/**
 * What the setup pages last showed of a domain's MX records and catch-all. The server asks about one at a time, the MX
 * records first; what was agreed to before stays part of the next request.
 */
export function useDomainConflicts() {
	const [mxRecords, setMxRecords] = useState<MxRecordView[] | null>(null);
	const [catchAll, setCatchAll] = useState<CatchAllConflict | null>(null);
	/** What is asked about now is not what was agreed to a moment ago. */
	const [changed, setChanged] = useState(false);
	const shown: DomainConfirmation = {
		confirmedMxRecords: mxRecords ?? undefined,
		confirmedCatchAll: catchAll?.catchAll,
	};
	return {
		mxRecords,
		catchAll,
		changed,
		shown,
		setMxRecords,
		/** Takes the question out of a refused answer to a request that carried `sent`; false when it asks nothing. */
		ask: (answer: DomainConflictAnswer, sent: DomainConfirmation): boolean => {
			const asksMx = answer.code === "MX_CONFLICT" || answer.code === "MX_RECORDS_CONFLICT";
			if (asksMx && answer.records?.length) {
				setChanged(sent.confirmedMxRecords !== undefined);
				setMxRecords(answer.records);
				setCatchAll(null);
				return true;
			}
			if (answer.code !== "CATCH_ALL_CONFLICT" || !answer.catchAll) return false;
			setChanged(sent.confirmedCatchAll !== undefined);
			setCatchAll(answer as CatchAllConflict);
			return true;
		},
		forget: () => {
			setMxRecords(null);
			setCatchAll(null);
			setChanged(false);
		},
	};
}
