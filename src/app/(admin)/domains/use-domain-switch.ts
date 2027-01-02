import { useQueryClient } from "@tanstack/react-query";
import { useRef, useState } from "react";
import { showLastingProblem } from "@/components/lasting-problem-toast";
import { MAILBOXES_CHANGED_EVENT } from "@/components/mailbox-provider-utils";
import { requestConfirmation } from "@/components/ui/confirm-dialog-utils";
import { keptRulesNote } from "@/lib/domains/catch-all-utils";
import type { SwitchOffImpact } from "@/lib/domains/switch-types";
import { requestJson } from "./api";
import { switchOffQuestion, unroutedText } from "./domain-switch-utils";
import type { Domain, DnsStatusSummary } from "./types";

type SwitchAnswer = { domain: Domain; unroutedAddresses: string[]; keptAddresses: string[] };
type DomainList = { domains: Domain[]; dns: Record<string, DnsStatusSummary> };

/** The on/off switch of each domain on the page: off asks first and says what stops, on does not. */
export function useDomainSwitch() {
	const qc = useQueryClient();
	// Read by the next press at once, so a second one while the first is out does nothing.
	const working = useRef(new Set<string>());
	const [pending, setPending] = useState<ReadonlySet<string>>(new Set());
	const [problems, setProblems] = useState<Readonly<Record<string, string>>>({});

	const change = async (domain: Domain, enabled: boolean, returnFocus: () => void) => {
		const url = `/api/domains/${domain.id}`;
		if (!enabled) {
			const question = switchOffQuestion(domain.hostname, await requestJson<SwitchOffImpact>(`${url}/switch`, "GET"));
			if (!(await requestConfirmation({ ...question, confirmLabel: "Switch off", returnFocus }))) return;
		}
		const answer = await requestJson<SwitchAnswer>(url, "PATCH", { enabled });
		const { disabledAt } = answer.domain;
		qc.setQueryData<DomainList>(
			["domains"],
			(list) =>
				list && {
					...list,
					domains: list.domains.map((item) => (item.id === domain.id ? { ...item, disabledAt } : item)),
				},
		);
		void qc.invalidateQueries({ queryKey: ["domains"] });
		// The addresses a mailbox can send from have changed.
		window.dispatchEvent(new Event(MAILBOXES_CHANGED_EVENT));
		if (answer.unroutedAddresses.length) showLastingProblem(unroutedText(domain.hostname, answer.unroutedAddresses));
		const kept = keptRulesNote(answer.keptAddresses);
		if (kept) showLastingProblem(kept, { warning: true });
	};

	const toggle = async (domain: Domain, enabled: boolean, returnFocus: () => void) => {
		if (working.current.has(domain.id)) return;
		working.current.add(domain.id);
		setPending(new Set(working.current));
		setProblems(({ [domain.id]: _gone, ...others }) => others);
		try {
			await change(domain, enabled, returnFocus);
		} catch (error) {
			const message = error instanceof Error ? error.message : "The domain could not be switched";
			setProblems((current) => ({ ...current, [domain.id]: message }));
		} finally {
			working.current.delete(domain.id);
			setPending(new Set(working.current));
		}
	};

	return { toggle, pending, problems };
}
