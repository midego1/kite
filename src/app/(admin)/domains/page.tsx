"use client";

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useRef, useState } from "react";
import { List } from "@/components/ui/list";
import { Globe2 } from "lucide-react";
import { authFetch } from "@/lib/auth/client";
import { useAuthMe } from "@/hooks/use-auth-me";
import type {
	DnsAuthRecord,
	DnsStatusSummary,
	Domain,
	DomainDnsCache,
	DomainDnsView,
	ReceivingProvider,
	SendingProvider,
} from "./types";
import DomainItemCard from "./DomainItemCard";
import { SectionRowSkeleton } from "@/components/page-skeletons";
import { AddDomainDialog } from "./add-domain-dialog";
import { CLOUDFLARE_ZONES_QUERY_KEY, CloudflareZonesSection } from "./cloudflare-zones-section";
import { useAddDomain } from "./use-add-domain";
import { useDomainSwitch } from "./use-domain-switch";
import { confirmMxReplacement } from "./api";
import toast from "react-hot-toast";
import { EmptyState, PageHeader } from "@/components/ui/page";

type DnsSetupFeedback = {
	domainId: string;
	record: DnsAuthRecord;
	state: "pending" | "success" | "error";
	message: string;
};

export default function DomainsPage() {
	const qc = useQueryClient();
	// Self-hosted installs without Cloudflare credentials manage DNS by hand.
	const { data: me } = useAuthMe();
	const managesDns = me?.managesDns ?? true;
	const refreshLists = () => {
		void qc.invalidateQueries({ queryKey: ["domains"] });
		void qc.invalidateQueries({ queryKey: CLOUDFLARE_ZONES_QUERY_KEY });
	};
	const add = useAddDomain(refreshLists);
	const domainSwitch = useDomainSwitch();
	const [setupFeedback, setSetupFeedback] = useState<DnsSetupFeedback | null>(null);
	const [expandedDomainId, setExpandedDomainId] = useState<string | null>(null);
	const expandedIdRef = useRef<string | null>(null);
	const [dnsLoading, setDnsLoading] = useState(false);
	const [dnsError, setDnsError] = useState<string | null>(null);
	const [dnsViews, setDnsViews] = useState<DomainDnsCache>({});

	const { data, isLoading } = useQuery({
		queryKey: ["domains"],
		queryFn: async () => {
			const res = await authFetch("/api/domains?includeDns=true");
			return (await res.json()) as {
				domains: Domain[];
				dns: Record<string, DnsStatusSummary>;
			};
		},
	});

	const remove = useMutation({
		mutationFn: async (id: string) => {
			const res = await authFetch(`/api/domains/${id}`, { method: "DELETE" });
			const json = (await res.json().catch(() => ({}))) as { error?: string; completed?: boolean };
			if (!res.ok) throw new Error(json.error ?? "Failed to remove");
			if (json.completed === false)
				toast(
					"The domain's mailboxes are still being deleted. The domain disappears from this list when that finishes.",
				);
		},
		onSuccess: refreshLists,
	});

	const loadDns = async (id: string) => {
		const res = await authFetch(`/api/domains/${id}/dns`);
		const json = (await res.json()) as {
			domain?: Domain;
			dns?: DomainDnsView;
			error?: string;
		};
		if (!res.ok || !json.domain || !json.dns) {
			throw new Error(json.error ?? "Failed to load DNS");
		}
		const loadedView = { domain: json.domain, dns: json.dns };
		setDnsViews((current) => ({ ...current, [id]: loadedView }));
	};

	const toggleDns = async (id: string) => {
		if (expandedDomainId === id) {
			expandedIdRef.current = null;
			setExpandedDomainId(null);
			setSetupFeedback((current) => (current?.state === "pending" ? current : null));
			setDnsLoading(false);
			setDnsError(null);
			return;
		}
		// Expand immediately and show a skeleton while the audit is fetched, rather
		// than leaving the card unchanged until the request resolves.
		expandedIdRef.current = id;
		setExpandedDomainId(id);
		setSetupFeedback((current) => (current?.state === "pending" ? current : null));
		setDnsError(null);
		if (dnsViews[id]) {
			setDnsLoading(false);
			return;
		}
		setDnsLoading(true);
		try {
			await loadDns(id);
		} catch (error) {
			if (expandedIdRef.current === id) {
				setDnsError(error instanceof Error ? error.message : "Failed to load DNS");
			}
		} finally {
			if (expandedIdRef.current === id) setDnsLoading(false);
		}
	};

	const [sendingBusy, setSendingBusy] = useState(false);
	const [sendingMessage, setSendingMessage] = useState<string | null>(null);

	const changeSendingProvider = async (provider: SendingProvider) => {
		if (!expandedDomainId) return;
		const id = expandedDomainId;
		setSendingBusy(true);
		setSendingMessage(null);
		try {
			const put = async (replaceMx: boolean) => {
				const res = await authFetch(`/api/domains/${id}/sending`, {
					method: "PUT",
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify({ provider, replaceMx }),
				});
				return {
					res,
					json: (await res.json()) as {
						warning?: string;
						error?: string;
						code?: string;
						records?: { content: string; priority: number }[];
					},
				};
			};
			let { res, json } = await put(false);
			// Cloudflare sending refuses while another service's MX records exist.
			if (await confirmMxReplacement(res, json)) ({ res, json } = await put(true));
			if (!res.ok) throw new Error(json.error ?? "Failed to change sending provider");
			if (json.warning) setSendingMessage(json.warning);
			await loadDns(id);
			qc.invalidateQueries({ queryKey: ["domains"] });
		} catch (error) {
			setSendingMessage(error instanceof Error ? error.message : "Failed to change sending provider");
		} finally {
			setSendingBusy(false);
		}
	};

	const [receivingBusy, setReceivingBusy] = useState(false);
	const [receivingMessage, setReceivingMessage] = useState<string | null>(null);

	const changeReceivingProvider = async (provider: ReceivingProvider) => {
		if (!expandedDomainId) return;
		const id = expandedDomainId;
		setReceivingBusy(true);
		setReceivingMessage(null);
		try {
			const res = await authFetch(`/api/domains/${id}/receiving`, {
				method: "PUT",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ provider }),
			});
			const json = (await res.json()) as { error?: string };
			if (!res.ok) throw new Error(json.error ?? "Failed to change receiving provider");
			await loadDns(id);
			qc.invalidateQueries({ queryKey: ["domains"] });
		} catch (error) {
			setReceivingMessage(error instanceof Error ? error.message : "Failed to change receiving provider");
		} finally {
			setReceivingBusy(false);
		}
	};

	const refreshExpandedDns = () => {
		if (!expandedDomainId) return;
		void loadDns(expandedDomainId).catch(() => undefined);
		qc.invalidateQueries({ queryKey: ["domains"] });
	};

	const setupDns = async (record: DnsAuthRecord) => {
		if (setupFeedback?.state === "pending") return;
		if (!expandedDomainId) return;
		const dnsView = dnsViews[expandedDomainId];
		if (!dnsView) return;
		const domainId = dnsView.domain.id;
		const label = record.toUpperCase();
		setSetupFeedback({
			domainId,
			record,
			state: "pending",
			message: `Setting up the ${label} record for ${dnsView.domain.hostname} in Cloudflare. This can take a moment.`,
		});
		try {
			const post = async (replaceMx: boolean) => {
				const res = await authFetch(`/api/domains/${dnsView.domain.id}/dns/setup`, {
					method: "POST",
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify({ record, replaceMx }),
				});
				return {
					res,
					json: (await res.json()) as {
						domain?: Domain;
						dns?: DomainDnsView;
						error?: string;
						code?: string;
						records?: { content: string; priority: number }[];
					},
				};
			};
			let { res, json } = await post(false);
			if (await confirmMxReplacement(res, json)) ({ res, json } = await post(true));
			if (!res.ok) throw new Error(json.error ?? "Failed to set up DNS record");
			if (json.domain && json.dns) {
				const updatedView = { domain: json.domain, dns: json.dns };
				setDnsViews((current) => ({
					...current,
					[domainId]: updatedView,
				}));
			} else await loadDns(domainId);
			qc.invalidateQueries({ queryKey: ["domains"] });
			const dnsStatus = json.dns?.audit?.[record].status;
			setSetupFeedback({
				domainId,
				record,
				state: "success",
				message:
					dnsStatus === "ok"
						? `Cloudflare setup finished for ${dnsView.domain.hostname}. The ${label} record is visible in public DNS.`
						: `Cloudflare setup finished for ${dnsView.domain.hostname}, but public DNS has not verified the ${label} record yet. DNS changes can take a few minutes to appear.`,
			});
		} catch (error) {
			setSetupFeedback({
				domainId,
				record,
				state: "error",
				message: error instanceof Error ? error.message : "Failed to set up DNS record",
			});
		}
	};

	return (
		<div className="space-y-6">
			<PageHeader
				title="Domains"
				description={
					managesDns
						? "Domains must be on your Cloudflare account, which manages their DNS. Choose per domain whether Cloudflare, Resend or Amazon SES receives and sends its mail."
						: "Add the domains this server receives mail for. Open DNS on a domain to see the MX, SPF and DMARC records to create."
				}
				actions={<AddDomainDialog add={add} />}
			/>
			<section className="space-y-3">
				{/* <div className="flex items-center justify-between">
					<span className="text-sm text-neutral-500">{(data?.domains ?? []).length} total</span>
				</div> */}
				{isLoading && <SectionRowSkeleton />}
				{!isLoading && (data?.domains ?? []).length === 0 && <EmptyState icon={Globe2} title="No domains yet" />}
				<List className="admin-domains">
					{(data?.domains ?? []).map((d) => {
						const dns = data?.dns?.[d.id];
						const domainSetup = setupFeedback?.domainId === d.id ? setupFeedback : null;
						const visibleSetup =
							domainSetup ?? (setupFeedback?.state === "pending" && expandedDomainId === d.id ? setupFeedback : null);
						return (
							<DomainItemCard
								key={d.id}
								dns={dns}
								dnsDetails={dnsViews[d.id]?.dns}
								onSendingProviderChange={changeSendingProvider}
								sendingProviderBusy={sendingBusy}
								sendingProviderMessage={expandedDomainId === d.id ? sendingMessage : null}
								onReceivingProviderChange={changeReceivingProvider}
								receivingProviderBusy={receivingBusy}
								receivingProviderMessage={expandedDomainId === d.id ? receivingMessage : null}
								onDnsChanged={refreshExpandedDns}
								dnsLoading={expandedDomainId === d.id && dnsLoading}
								dnsError={expandedDomainId === d.id ? dnsError : null}
								expanded={expandedDomainId === d.id}
								onToggleDns={toggleDns}
								onSetup={setupDns}
								setupRecord={domainSetup?.state === "pending" ? domainSetup.record : null}
								setupStatus={visibleSetup ? { state: visibleSetup.state, message: visibleSetup.message } : null}
								item={d}
								managesDns={managesDns}
								remove={remove}
								onSwitch={domainSwitch.toggle}
								switching={domainSwitch.pending.has(d.id)}
								switchProblem={domainSwitch.problems[d.id]}
							/>
						);
					})}
				</List>
			</section>
			{managesDns && <CloudflareZonesSection onAdd={add.openFor} adding={add.pending} />}
		</div>
	);
}
