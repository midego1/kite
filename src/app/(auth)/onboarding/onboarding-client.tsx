"use client";

import { useRouter } from "next/navigation";
import { useEffect, useRef, useState } from "react";
import { AlertTriangle, ArrowRight, CheckCircle2, LoaderCircle, MailPlus } from "lucide-react";
import { AuthShell } from "@/components/auth/auth-shell";
import { OnboardingChecklistCard } from "@/components/admin-onboarding-checklist-card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import { checkDomain, createDomain, createMailbox, getDomains } from "./utils";
import type { MxRecordView } from "@/lib/domains/mx-conflict-types";
import type { DomainCreateResult, DomainPreflight } from "./types";
import { SkipDnsSwitch } from "@/components/skip-dns-switch";

type OnboardingStep = 1 | 2 | 3;

const STEP_TITLES: Record<OnboardingStep, string> = {
	1: "Connect mail routing",
	2: "Create your first mailbox",
	3: "Get started",
};

const STEP_DESCRIPTIONS: Record<OnboardingStep, string> = {
	1: "Add the Cloudflare domain that will receive mail and optionally send through this workspace.",
	2: "Choose the mailbox address that should open directly into the inbox.",
	3: "A short checklist for setting up the optional parts. Nothing here is required, and it stays on the admin overview until you dismiss it.",
};

export function OnboardingClient() {
	const router = useRouter();
	const [step, setStep] = useState<OnboardingStep>(1);
	const [hostname, setHostname] = useState("");
	const [domainCheck, setDomainCheck] = useState<DomainPreflight | null>(null);
	const [domainChecking, setDomainChecking] = useState(false);
	const [enableSending, setEnableSending] = useState(false);
	const [skipDns, setSkipDns] = useState(false);
	const domainCheckRevision = useRef(0);
	const [domainId, setDomainId] = useState("");
	const [localPart, setLocalPart] = useState("me");
	const [error, setError] = useState<string | null>(null);
	/** The other service's MX records as they were last shown; continuing confirms exactly these. */
	const [mxRecords, setMxRecords] = useState<MxRecordView[] | null>(null);
	const [loading, setLoading] = useState(false);

	useEffect(() => {
		void getDomains()
			.then((data) => {
				const primary = data.domains?.[0];
				if (!primary) return;
				setDomainId(primary.id);
				setHostname(primary.hostname);
				setStep(2);
			})
			.catch(() => undefined);
	}, []);

	async function addDomain(confirmedMxRecords?: MxRecordView[]) {
		setLoading(true);
		setError(null);

		const normalized = hostname.toLowerCase().trim();
		if (skipDns) return finishDomain(await createDomain(normalized, { skipDns: true }));
		let checkedDomain = domainCheck;
		let sendingRequested = enableSending;
		if (checkedDomain?.hostname !== normalized) {
			const result = await checkDomain(normalized);
			if (!result.ok || !result.domain) {
				setLoading(false);
				setError(result.error ?? "Domain check failed");
				return;
			}
			checkedDomain = result.domain;
			sendingRequested = false;
			setDomainCheck(result.domain);
			setEnableSending(sendingRequested);
		}
		if (!checkedDomain) {
			setLoading(false);
			setError("Domain check failed");
			return;
		}

		finishDomain(await createDomain(checkedDomain.hostname, { enableSending: sendingRequested, confirmedMxRecords }));
	}

	function finishDomain({ ok, data }: { ok: boolean; data: DomainCreateResult }) {
		setLoading(false);
		if (!ok || !data.domain) {
			if (data.code === "MX_CONFLICT" && data.records?.length) {
				setMxRecords(data.records);
				setError(null);
				return;
			}
			setError(data.error ?? "Failed to add domain");
			return;
		}
		setMxRecords(null);
		setDomainId(data.domain.id);
		setStep(2);
	}

	async function inspectDomain() {
		const normalized = hostname.toLowerCase().trim();
		if (skipDns || normalized.length < 3 || domainCheck?.hostname === normalized) return;

		const revision = ++domainCheckRevision.current;
		setDomainChecking(true);
		setError(null);
		setMxRecords(null);
		const result = await checkDomain(normalized);
		if (revision !== domainCheckRevision.current) return;
		setDomainChecking(false);
		if (!result.ok || !result.domain) {
			setDomainCheck(null);
			setEnableSending(false);
			setError(result.error ?? "Domain check failed");
			return;
		}

		setDomainCheck(result.domain);
		setEnableSending(false);
	}

	async function addMailbox() {
		setLoading(true);
		setError(null);

		const { ok, data } = await createMailbox(domainId, localPart);
		setLoading(false);
		if (!ok) {
			setError(data.error ?? "Failed to create mailbox");
			return;
		}
		setStep(3);
	}

	return (
		<AuthShell
			icon={MailPlus}
			title={STEP_TITLES[step]}
			description={STEP_DESCRIPTIONS[step]}
			steps={[
				{ label: "Domain", active: step === 1 },
				{ label: "Mailbox", active: step === 2 },
				{ label: "Get started", active: step === 3 },
			]}
			footer={
				step === 3 ? undefined : (
					<span className="inline-flex items-center gap-2 text-neutral-500">
						Setup completes in the inbox
						<ArrowRight className="h-4 w-4 rtl:-scale-x-100" />
					</span>
				)
			}
		>
			<div className="space-y-5">
				{step === 1 && (
					<>
						<p className="auth-note rounded-lg bg-[#eaf1fb] px-4 py-3 text-sm leading-6 text-neutral-700">
							Your domain must use Cloudflare DNS on the same account as{" "}
							<code className="no-font-mono text-xs font-semibold text-blue-800">CF_TOKEN</code>.
						</p>
						<div className="space-y-2">
							<Label htmlFor="domain">Domain</Label>
							<Input
								id="domain"
								value={hostname}
								onChange={(e) => {
									setHostname(e.target.value);
									if (domainCheck?.hostname !== e.target.value.toLowerCase().trim()) {
										setDomainCheck(null);
										setEnableSending(false);
										setMxRecords(null);
									}
								}}
								onBlur={() => void inspectDomain()}
								placeholder="example.com"
							/>
						</div>
						<SkipDnsSwitch
							id="onboarding-skip-dns"
							checked={skipDns}
							onCheckedChange={(checked) => {
								domainCheckRevision.current++;
								setDomainChecking(false);
								setSkipDns(checked);
								setError(null);
								setMxRecords(null);
							}}
							disabled={loading}
						/>
						{!skipDns && (
							<>
								<div className="flex items-center justify-between gap-4 rounded-lg bg-neutral-50 px-4 py-3">
									<div>
										<Label htmlFor="onboarding-enable-sending">Enable sending</Label>
										<p className="mt-1 text-xs leading-5 text-neutral-500">
											{domainChecking
												? "Checking Cloudflare access..."
												: domainCheck
													? enableSending
														? "Required to send email."
														: "Receive-only mode."
													: "Leave the domain field to verify it."}
										</p>
									</div>
									{domainChecking ? (
										<LoaderCircle className="h-4 w-4 animate-spin text-neutral-500" />
									) : (
										<Switch
											id="onboarding-enable-sending"
											checked={enableSending}
											onCheckedChange={setEnableSending}
											disabled={!domainCheck}
										/>
									)}
								</div>
								{domainCheck && (
									<div className="flex items-center gap-3 rounded-lg border border-[#22c55e]/25 bg-[#22c55e]/10 text-[#166534] dark:text-[#86c99d] px-4 py-3 text-sm">
										<CheckCircle2 className="h-4 w-4" />
										Domain found in Cloudflare as {domainCheck.zone.name}
									</div>
								)}
							</>
						)}
						{mxRecords && (
							<div className="auth-caution space-y-3 rounded-lg border border-[#f59e0b]/25 bg-[#f59e0b]/10 text-[#8a4b0a] dark:text-[#d4a35a] px-4 py-4">
								<div className="flex items-start gap-3">
									<AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
									<div className="min-w-0 space-y-2 text-sm leading-6">
										<p>
											These MX records deliver mail to another provider. Continuing deletes them and replaces them with
											Cloudflare Email Routing, so the previous provider will stop receiving mail.
										</p>
										<ul aria-label="Existing MX records" className="[overflow-wrap:anywhere]">
											{mxRecords.map((record, index) => (
												<li key={index}>
													{record.priority} {record.content}
												</li>
											))}
										</ul>
									</div>
								</div>
								<Button
									onClick={() => void addDomain(mxRecords)}
									disabled={loading}
									className="h-10 w-full [@media(pointer:coarse)]:h-11"
								>
									{loading ? "Replacing MX records..." : "Delete MX records and continue"}
								</Button>
							</div>
						)}
						{!mxRecords && (
							<Button
								onClick={() => void addDomain()}
								disabled={!hostname || loading || domainChecking}
								className="h-10 w-full [@media(pointer:coarse)]:h-11"
							>
								{loading ? "Adding..." : "Add domain"}
							</Button>
						)}
					</>
				)}
				{step === 2 && (
					<>
						<div className="space-y-2">
							<Label htmlFor="localPart">Mailbox address</Label>
							<div className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-2">
								<Input
									id="localPart"
									value={localPart}
									onChange={(e) => setLocalPart(e.target.value)}
									className="min-w-0"
								/>
								<span className="max-w-36 truncate text-sm font-medium text-neutral-500">@{hostname}</span>
							</div>
						</div>
						<Button
							onClick={addMailbox}
							disabled={!localPart || loading}
							className="h-10 w-full [@media(pointer:coarse)]:h-11"
						>
							{loading ? "Creating..." : "Continue"}
						</Button>
					</>
				)}
				{step === 3 && (
					<>
						<OnboardingChecklistCard />
						<Button onClick={() => router.push("/inbox")} className="h-10 w-full [@media(pointer:coarse)]:h-11">
							Go to inbox
						</Button>
					</>
				)}
				{error && (
					<p
						role="alert"
						className="auth-error rounded-lg border border-[#ef4444]/25 bg-[#ef4444]/10 text-[#b91c1c] dark:text-[#f19999] px-4 py-3 text-sm font-medium"
					>
						{error}
					</p>
				)}
			</div>
		</AuthShell>
	);
}
