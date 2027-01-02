import type { MxRecordView } from "./mx-conflict-types";

/** One thing an Email Routing rule does with mail, as Cloudflare gives it: `forward` or `worker` with names, `drop`. */
export type RoutingActionView = { type: string; value: string[] };

/** A rule for one address, which gets that address's mail before the catch-all does. */
export type RoutingRuleView = { address: string; actions: RoutingActionView[] };

/** Rules for addresses on a domain that keep their mail away from Kite; they stay as they are. */
export type RulesElsewhere = {
	rules: RoutingRuleView[];
	/** How many more such rules there are than `rules` names. */
	moreRules: number;
};

/** What an added domain's answer says about addresses whose mail Kite does not get. */
export type AddedDomainRouting = {
	/** Addresses of all-domains mailboxes on a new subdomain for which Cloudflare took no rule. */
	unroutedAddresses?: string[];
	/** The rules that stay; null when they could not be read, left out when the domain does not receive this way. */
	rulesElsewhere?: RulesElsewhere | null;
};

/** What a zone's catch-all does now, shown to the person who has to agree to replace it. */
export type CatchAllConflict = RulesElsewhere & {
	/** The zone's name, which is the domain that is being added: a subdomain has no catch-all. */
	zone: string;
	catchAll: RoutingActionView[];
};

/**
 * Permission to replace the catch-all: the actions the person saw, which must still be exactly its actions, or `true`
 * for the documented `replaceMxRecords` of `POST /api/v1/domains`, which replaces whatever is there.
 */
export type CatchAllReplacement = boolean | RoutingActionView[];

/** What the person saw and agreed to replace, as an add sends it. */
export type DomainConfirmation = { confirmedMxRecords?: MxRecordView[]; confirmedCatchAll?: RoutingActionView[] };

/** The part of a refused add that says what has to be agreed to first. */
export type DomainConflictAnswer = { code?: string; records?: MxRecordView[] } & Partial<CatchAllConflict>;
