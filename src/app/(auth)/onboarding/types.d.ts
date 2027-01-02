import type { MxRecordView } from "@/lib/domains/mx-conflict-types";

export type DomainListResult = {
	domains?: { id: string; hostname: string }[];
};

export type DomainCreateResult = {
	domain?: { id: string };
	error?: string;
	code?: "MX_CONFLICT" | "MX_RECORDS_CONFLICT";
	records?: MxRecordView[];
};

export type DomainPreflight = {
	hostname: string;
	zone: { id: string; name: string };
};

export type DomainPreflightResponse = {
	ok: boolean;
	domain?: DomainPreflight;
	error?: string;
};

export type MailboxCreateResult = {
	error?: string;
};
