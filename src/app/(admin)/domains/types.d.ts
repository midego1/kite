import type { RulesElsewhere } from "@/lib/domains/catch-all-types";
export type SendingProvider = "none" | "cloudflare" | "resend" | "ses";
export type ReceivingProvider = "none" | "cloudflare" | "resend" | "ses";

export type Domain = {
	id: string;
	hostname: string;
	status: string;
	routingEnabled: boolean;
	sendingEnabled: boolean;
	sendingRequested: boolean;
	sendingProvider: SendingProvider;
	receivingProvider: ReceivingProvider;
	zoneId: string;
	/** Added with "Skip DNS setup": Kite has not checked or changed its DNS. Absent before the migration. */
	dnsSkipped?: boolean;
	/** Since when it is switched off (an ISO time); null or absent while it is on. */
	disabledAt?: string | null;
};

export type AddDomainProviderFieldsProps = {
	receivingProvider: ReceivingProvider;
	onReceivingProviderChange: (provider: ReceivingProvider) => void;
	sendingProvider: SendingProvider;
	onSendingProviderChange: (provider: SendingProvider) => void;
	checking: boolean;
};

export type DomainPreflight = {
	hostname: string;
	zone: { id: string; name: string };
	/** Old rules that send mail elsewhere again once the add turns Email Routing on. */
	wakingRules?: RulesElsewhere;
};

export type DomainPreflightResponse = {
	ok: boolean;
	domain?: DomainPreflight;
	error?: string;
};

export type DnsRecord = {
	type?: string;
	name?: string;
	content?: string;
	priority?: number;
};

export type DnsAuthRecord = "mx" | "spf" | "dkim" | "dmarc";

export type DnsAuthStatus = "ok" | "missing" | "unknown";

export type DnsAuthCheck = {
	record: DnsAuthRecord;
	label: string;
	name: string;
	status: DnsAuthStatus;
	found: string[];
};

export type DomainDnsAudit = Record<DnsAuthRecord, DnsAuthCheck>;

export type DnsStatusSummary = {
	routing: { configured: boolean; missing: string[] };
	sending: { configured: boolean; records: string[] };
	auth?: Record<DnsAuthRecord, DnsAuthStatus>;
};

export type DomainDnsView = {
	routing: {
		records: DnsRecord[];
		missing: DnsRecord[];
		status?: string;
	};
	sending: DnsRecord[];
	sendingEnabled: boolean;
	dkimSelector?: string;
	sendingSubdomain?: { name: string; tag: string };
	audit?: DomainDnsAudit;
};

export type DomainDnsCache = Record<string, { domain: Domain; dns: DomainDnsView }>;

export type DomainDnsDetailsProps = {
	domain: Domain;
	dns: DomainDnsView;
	/** Whether this install has Cloudflare credentials, so Kite can set DNS records up itself. */
	managesDns?: boolean;
	onSendingProviderChange?: (provider: SendingProvider) => void;
	sendingProviderBusy?: boolean;
	sendingProviderMessage?: string | null;
	onReceivingProviderChange?: (provider: ReceivingProvider) => void;
	receivingProviderBusy?: boolean;
	receivingProviderMessage?: string | null;
	/** Reload the DNS view after a setup that changed the zone. */
	onDnsChanged?: () => void;
	onSetup?: (record: DnsAuthRecord) => void;
	setupRecord?: DnsAuthRecord | null;
	setupStatus?: { state: "pending" | "success" | "error"; message: string } | null;
};

export type DomainItemCardProps = {
	item: Domain;
	dns?: DnsStatusSummary;
	dnsDetails?: DomainDnsView;
	managesDns?: boolean;
	onSendingProviderChange?: (provider: SendingProvider) => void;
	sendingProviderBusy?: boolean;
	sendingProviderMessage?: string | null;
	onReceivingProviderChange?: (provider: ReceivingProvider) => void;
	receivingProviderBusy?: boolean;
	receivingProviderMessage?: string | null;
	onDnsChanged?: () => void;
	dnsLoading?: boolean;
	dnsError?: string | null;
	expanded?: boolean;
	onSwitch: (domain: Domain, enabled: boolean, returnFocus: () => void) => void;
	switching: boolean;
	/** Why the last try to switch it did not work. */
	switchProblem?: string;
	remove: {
		mutate: (id: string) => void;
		isPending: boolean;
		isError: boolean;
		variables: string | undefined;
		error: Error | null;
	};
	onToggleDns: (id: string) => void;
	onSetup?: (record: DnsAuthRecord) => void;
	setupRecord?: DnsAuthRecord | null;
	setupStatus?: { state: "pending" | "success" | "error"; message: string } | null;
};
