import { Button } from "@/components/ui/button";
import { LoaderCircle } from "lucide-react";
import {
	ROW_BUTTON_CLASS,
	dnsAuthDescriptions,
	dnsAuthRecords,
	getDnsAuthItemClass,
	getSendingStatusLabel,
} from "./utils";
import { ROW_GRID, StatusBadge, StatusRow } from "./status-row";
import AssistantAddressSection from "./AssistantAddressSection";
import CloudflareReceivingConfig from "./CloudflareReceivingConfig";
import DnsSetupFeedback from "./DnsSetupFeedback";
import ReceivingSetupSection from "./ReceivingSetupSection";
import SendingSetupSection from "./SendingSetupSection";
import type { DnsAuthRecord, DomainDnsDetailsProps } from "./types";

/** Where the domain's records have to be created, which differs for a skipped and a manually managed domain. */
function ManualDnsNotice({ skipped, canSetUp }: { skipped: boolean; canSetUp: boolean }) {
	if (!skipped) {
		return (
			<p className="text-xs text-neutral-500">
				DNS is managed manually for this domain, so records must be created where the domain&apos;s nameservers are
				hosted.
			</p>
		);
	}
	return (
		<p className="ui-notice ui-notice-warning rounded-lg border border-[#f59e0b]/25 bg-[#f59e0b]/10 text-[#8a4b0a] dark:text-[#d4a35a] px-3 py-2 text-xs leading-5">
			DNS setup was skipped when this domain was added, so Kite has not checked or changed its records and mail will not
			arrive until they are set.{" "}
			{canSetUp
				? "Setup creates a record on the domain's Cloudflare zone; otherwise create the records where its nameservers are hosted."
				: "Create the records where the domain's nameservers are hosted."}
		</p>
	);
}

export default function DomainDnsDetails({
	domain,
	dns,
	onSetup,
	setupRecord,
	setupStatus,
	onSendingProviderChange,
	sendingProviderBusy,
	sendingProviderMessage,
	onReceivingProviderChange,
	receivingProviderBusy,
	receivingProviderMessage,
	onDnsChanged,
	managesDns = true,
}: DomainDnsDetailsProps) {
	const audit = dns.audit;
	const skipped = domain.dnsSkipped === true;
	// A skipped domain keeps the manual zone until its first Cloudflare setup adopts the real zone,
	// so with Cloudflare credentials its Setup buttons stay available.
	const manual = domain.zoneId === "manual" && !(skipped && managesDns);
	const subdomain = dns.sendingSubdomain;
	const sendingOk = subdomain ? dns.sendingEnabled : manual && domain.sendingEnabled;
	const sendingLabel = getSendingStatusLabel(subdomain?.name, dns.sendingEnabled, manual, domain.sendingEnabled);
	const routingOk = dns.routing.missing.length === 0 && (dns.routing.records.length > 0 || domain.routingEnabled);
	const routingLabel = routingOk
		? "Email routing is configured"
		: dns.routing.missing.length > 0
			? `${dns.routing.missing.length} DNS record${dns.routing.missing.length === 1 ? "" : "s"} missing`
			: "No routing DNS records found";

	const auditRow = (record: DnsAuthRecord) => {
		if (!audit) return null;
		const item = audit[record];
		const ok = item.status === "ok";
		return (
			<li key={record} className={`${ROW_GRID} ${getDnsAuthItemClass(item.status)}`}>
				<StatusBadge ok={ok} tone={item.status === "missing" ? "red" : "neutral"} />
				<span className="min-w-0">
					<span className="block font-medium text-neutral-900">{item.label} record</span>
					<span className="block text-xs text-neutral-500">{dnsAuthDescriptions[record]}</span>
				</span>
				{ok ? (
					<span className="min-w-0 break-all text-neutral-500">
						{item.found.length > 0 ? item.found.join(", ") : item.name}
					</span>
				) : (
					<Button
						variant="outline"
						size="sm"
						className={`shrink-0 ${ROW_BUTTON_CLASS}`}
						disabled={manual || setupStatus?.state === "pending"}
						title={manual ? "DNS for this domain is managed manually" : `Create the ${item.label} record`}
						onClick={() => onSetup?.(record)}
					>
						{setupRecord === record ? (
							<>
								<LoaderCircle className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
								Setting up…
							</>
						) : (
							"Setup"
						)}
					</Button>
				)}
			</li>
		);
	};

	const cloudflareConfig = (
		<ul className="space-y-2">
			<StatusRow ok={!!sendingOk} title="Email Sending" hint="Sends outgoing email from this domain">
				{sendingLabel}
			</StatusRow>
		</ul>
	);

	const cloudflareReceiving = (
		<CloudflareReceivingConfig
			domainId={domain.id}
			routingOk={routingOk}
			routingLabel={routingLabel}
			manual={manual}
			onChanged={onDnsChanged}
		/>
	);

	return (
		<div className="px-4 pb-4 pt-4 sm:px-5 sm:pb-5">
			{audit && (
				<section>
					<h2 className="text-base font-semibold text-neutral-900">Domain setup</h2>
					<p className="mt-0.5 text-sm text-neutral-500">
						Review the DNS authentication that keeps mail deliverable, whichever services send and receive it.
					</p>
					<ul className="mt-3 space-y-2">{dnsAuthRecords.map(auditRow)}</ul>
					<DnsSetupFeedback status={setupStatus} />
					{(manual || skipped) && <ManualDnsNotice skipped={skipped} canSetUp={!manual} />}
				</section>
			)}
			<ReceivingSetupSection
				domain={domain}
				onChange={onReceivingProviderChange}
				busy={receivingProviderBusy}
				message={receivingProviderMessage}
				cloudflareConfig={cloudflareReceiving}
				cloudflareOk={routingOk}
			/>
			<SendingSetupSection
				domain={domain}
				onChange={onSendingProviderChange}
				busy={sendingProviderBusy}
				message={sendingProviderMessage}
				cloudflareConfig={cloudflareConfig}
				cloudflareOk={!!sendingOk && audit?.dkim.status === "ok"}
			/>
			<AssistantAddressSection domain={domain} />
		</div>
	);
}
