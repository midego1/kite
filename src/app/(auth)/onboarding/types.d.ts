import type { AddedDomainRouting, DomainConflictAnswer, RulesElsewhere } from "@/lib/domains/catch-all-types";

export type DomainListResult = {
	domains?: { id: string; hostname: string }[];
};

export type DomainCreateResult = {
	domain?: { id: string };
	error?: string;
} & DomainConflictAnswer &
	AddedDomainRouting;

export type DomainPreflight = {
	hostname: string;
	zone: { id: string; name: string };
	wakingRules?: RulesElsewhere;
};

export type DomainPreflightResponse = {
	ok: boolean;
	domain?: DomainPreflight;
	error?: string;
};

export type MailboxCreateResult = {
	error?: string;
};
