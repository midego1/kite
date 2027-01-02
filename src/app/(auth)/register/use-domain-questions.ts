import { useEffect, useState } from "react";
import { useDomainConflicts } from "@/components/use-domain-conflicts";
import { useKeyChanged } from "@/hooks/use-synced-state";
import type { DomainConfirmation, DomainConflictAnswer, RulesElsewhere } from "@/lib/domains/catch-all-types";
import { mxCheckBlocksSubmit } from "./mx-status-utils";
import { checkExistingMx } from "./utils";

/**
 * What the account step asks about the domain before it may be set up: its MX records, read as the step opens, and a
 * catch-all in use, which the server names when it refuses. `agreed` holds exactly what was shown and ticked.
 */
export function useDomainQuestions({
	domain,
	active,
	onError,
}: {
	domain: string | null;
	active: boolean;
	onError: (error: string | null) => void;
}) {
	const conflicts = useDomainConflicts();
	const { mxRecords, catchAll, setMxRecords } = conflicts;
	const [checking, setChecking] = useState(true);
	const [revision, setRevision] = useState(0);
	const [replaceMx, setReplaceMx] = useState(false);
	const [replaceCatchAll, setReplaceCatchAll] = useState(false);
	const [wakingRules, setWakingRules] = useState<RulesElsewhere>();

	if (useKeyChanged(JSON.stringify([active, domain, revision])) && active && domain) {
		setChecking(true);
		conflicts.forget();
		setReplaceMx(false);
		setReplaceCatchAll(false);
		setWakingRules(undefined);
		onError(null);
	}

	useEffect(() => {
		if (!active || !domain) return;
		let current = true;
		const failed = (message?: unknown) =>
			onError(typeof message === "string" ? message : "Could not check existing MX records");
		void checkExistingMx(domain)
			.then(({ ok, data }) => {
				if (!current) return;
				setChecking(false);
				setWakingRules(data.wakingRules);
				if (ok && data.records) setMxRecords(data.records);
				else failed(data.error);
			})
			.catch((error: unknown) => {
				if (!current) return;
				setChecking(false);
				failed(error instanceof Error ? error.message : undefined);
			});
		return () => {
			current = false;
		};
	}, [active, domain, revision, onError, setMxRecords]);

	const agreed: DomainConfirmation = {
		confirmedMxRecords: replaceMx ? conflicts.shown.confirmedMxRecords : undefined,
		confirmedCatchAll: replaceCatchAll ? conflicts.shown.confirmedCatchAll : undefined,
	};
	return {
		checking,
		mxRecords,
		catchAll,
		wakingRules,
		changed: conflicts.changed,
		replaceMx,
		setReplaceMx,
		replaceCatchAll,
		setReplaceCatchAll,
		agreed,
		blocked: mxCheckBlocksSubmit({
			skipDns: false,
			checking,
			records: mxRecords,
			replaceRecords: replaceMx,
			catchAll,
			replaceCatchAll,
		}),
		retry: () => setRevision((value) => value + 1),
		/** Shows what a refused registration asks; false when it was refused for something else. */
		ask: (answer: DomainConflictAnswer): boolean => {
			if (!conflicts.ask(answer, agreed)) return false;
			if (answer.catchAll === undefined) setReplaceMx(false);
			setReplaceCatchAll(false);
			return true;
		},
	};
}

export type DomainQuestions = ReturnType<typeof useDomainQuestions>;
