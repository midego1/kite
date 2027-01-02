import { CheckCircle2, Plus } from "lucide-react";
import { mobilePrimaryActionAboveNavClass } from "@/components/page-header-utils";
import { WakingRulesNotice } from "@/components/domain-conflict-notices";
import { SkipDnsSwitch } from "@/components/skip-dns-switch";
import { Button } from "@/components/ui/button";
import {
	Dialog,
	DialogContent,
	DialogDescription,
	DialogHeader,
	DialogTitle,
	DialogTrigger,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import AddDomainProviderFields from "./AddDomainProviderFields";
import { ApiError } from "./api";
import { ADD_DOMAIN_FORM_ID, type AddDomainState } from "./use-add-domain";

const ERROR_CLASS =
	"ui-notice ui-notice-error rounded-lg border border-[#ef4444]/25 bg-[#ef4444]/10 text-[#b91c1c] dark:text-[#f19999] px-4 py-3 text-sm";

function AddDomainError({ error, skipDns }: { error: Error; skipDns: boolean }) {
	// A conflict (409) says itself what is in the way; the token's permissions are not it.
	const showPermissions = !skipDns && !(error instanceof ApiError && error.status === 409);
	return (
		<div role="alert" className={`${ERROR_CLASS} space-y-3`}>
			<p className="[overflow-wrap:anywhere]">{error.message}</p>
			{showPermissions && (
				<div className="space-y-2">
					<p className="font-medium">Check that your Cloudflare API token has these permissions:</p>
					<ul className="list-disc space-y-1 ps-5">
						<li>
							All accounts — DNS Settings:Edit, Email Routing Addresses:Edit; Email Sending:Edit for outbound mail
						</li>
						<li>All zones — DNS Settings:Edit, Email Routing Rules:Edit, Zone Settings:Edit, DNS:Edit</li>
					</ul>
				</div>
			)}
		</div>
	);
}

/** "New domain" and its dialog, which also opens from the list of Cloudflare domains (`add.openFor`). */
export function AddDomainDialog({ add }: { add: AddDomainState }) {
	return (
		<Dialog open={add.open} onOpenChange={add.setOpen}>
			<DialogTrigger asChild>
				<Button className={mobilePrimaryActionAboveNavClass}>
					<Plus className="h-4 w-4" />
					New domain
				</Button>
			</DialogTrigger>
			<DialogContent
				data-area="admin"
				className="max-h-[calc(100vh-4rem)] overflow-y-auto"
				onCloseAutoFocus={(event) => {
					if (add.returnFocus()) event.preventDefault();
				}}
			>
				<DialogHeader>
					<DialogTitle>Add domain</DialogTitle>
					<DialogDescription>
						Connect a Cloudflare zone, then choose which service receives its mail and whether Kite should provision
						Email Sending.
					</DialogDescription>
				</DialogHeader>
				<div id={ADD_DOMAIN_FORM_ID} tabIndex={-1} className="space-y-4 outline-hidden">
					<div className="space-y-2">
						<Label htmlFor="hostname">Hostname</Label>
						<Input
							id="hostname"
							value={add.hostname}
							onChange={(event) => add.changeHostname(event.target.value)}
							onBlur={add.checkHostname}
							placeholder="example.com"
						/>
					</div>
					<SkipDnsSwitch
						id="skip-dns"
						checked={add.skipDns}
						onCheckedChange={add.changeSkipDns}
						disabled={add.pending}
					/>
					{!add.skipDns && (
						<AddDomainProviderFields
							receivingProvider={add.receivingProvider}
							onReceivingProviderChange={add.setReceivingProvider}
							sendingProvider={add.sendingProvider}
							onSendingProviderChange={add.setSendingProvider}
							checking={add.checking}
						/>
					)}
					{add.check && !add.skipDns && (
						<div className="flex items-center gap-3 rounded-lg border border-[#22c55e]/25 bg-[#22c55e]/10 text-[#166534] dark:text-[#86c99d] px-4 py-3 text-sm">
							<CheckCircle2 className="h-4 w-4" />
							Domain found in Cloudflare as {add.check.zone.name}
						</div>
					)}
					{add.check?.wakingRules && !add.skipDns && add.receivingProvider === "cloudflare" && (
						<WakingRulesNotice found={add.check.wakingRules} />
					)}
					{add.checkError && (
						<p role="alert" className={ERROR_CLASS}>
							{add.checkError}
						</p>
					)}
					{add.error && <AddDomainError error={add.error} skipDns={add.skipDns} />}
					{add.declined && (
						<p role="status" className="text-sm text-neutral-600">
							The domain was not added, and nothing was changed in Cloudflare.
						</p>
					)}
					<Button onClick={add.submit} disabled={!add.hostname || (add.checking && !add.skipDns) || add.pending}>
						{add.pending ? "Adding..." : "Add domain"}
					</Button>
				</div>
			</DialogContent>
		</Dialog>
	);
}
