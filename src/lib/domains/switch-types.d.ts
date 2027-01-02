import type { DomainRow } from "@/lib/domains/types";

/** What `GET /api/domains/[id]/switch` answers: what switching the domain off would stop. */
export type SwitchOffImpact = {
	/** Kite's own mail (password resets, sign-in notices, alerts) goes out from this domain now. */
	sendsSystemMail: boolean;
	/** And no other domain that is on could take that over. */
	onlySystemSender: boolean;
	/** Scheduled and waiting messages from the domain, which fail at their time. */
	waitingMessages: number;
	/** People whose recovery address is on the domain, where a reset link no longer arrives. */
	recoveryAddresses: number;
	receivingProvider: DomainRow["receivingProvider"];
};
