import { Fragment } from "react";
import * as DropdownMenu from "@radix-ui/react-dropdown-menu";
import { Button } from "@/components/ui/button";
import { ListRow } from "@/components/ui/list";
import DomainDnsDetails from "./DomainDnsDetails";
import DomainDnsSkeleton from "./DomainDnsSkeleton";
import { dnsAuthRecords, getDnsAuthStatusLabel } from "./utils";
import { ChevronDown, ChevronRight, Globe2, MoreVertical, Trash2 } from "lucide-react";
import DomainStatusBadges, { StatusIcon } from "./DomainStatusBadges";
import type { DomainItemCardProps } from "./types";
import { DomainSwitch } from "./domain-switch";
import { cn } from "@/lib/utils";
import { requestConfirmation } from "@/components/ui/confirm-dialog-utils";

export default function DomainItemCard({
	item,
	dns,
	dnsDetails,
	managesDns,
	onSendingProviderChange,
	sendingProviderBusy,
	sendingProviderMessage,
	onReceivingProviderChange,
	receivingProviderBusy,
	receivingProviderMessage,
	onDnsChanged,
	dnsLoading = false,
	dnsError,
	expanded = false,
	onSwitch,
	switching,
	switchProblem,
	remove,
	onToggleDns,
	onSetup,
	setupRecord,
	setupStatus,
}: DomainItemCardProps) {
	const auth = dns?.auth;
	const off = !!item.disabledAt;
	const noteId = `domain-switch-note-${item.id}`;

	return (
		<ListRow className="group @container relative flex-col items-stretch gap-3 max-md:rounded-none max-md:border-b max-md:border-neutral-200 max-md:px-0 max-md:py-4 max-md:last:border-b-0">
			{/* By the row's own width: beside the menu of a tablet it can be narrower than on a phone. */}
			<div className="flex flex-col items-start gap-3 pt-11 @[9rem]:pt-0 @md:flex-row @md:gap-4">
				<span
					className={cn(
						"relative hidden h-10 w-10 shrink-0 items-center justify-center overflow-hidden rounded-lg bg-neutral-100 text-neutral-600 @[9rem]:flex",
						off && "opacity-50 grayscale",
					)}
				>
					<Globe2 className="h-5 w-5" />
					<img
						src={`https://${item.hostname}/favicon.ico`}
						alt=""
						className="absolute inset-0 h-full w-full object-contain p-1"
						onError={(event) => event.currentTarget.remove()}
					/>
				</span>

				<div className="flex w-full min-w-0 flex-1 flex-col gap-2">
					<span
						className={cn(
							"min-w-0 truncate text-sm font-semibold @md:me-28",
							off ? "text-neutral-500" : "text-neutral-900",
						)}
					>
						{item.hostname}
					</span>

					<DomainStatusBadges item={item} />
					{off && (
						<p id={noteId} className="text-xs leading-5 text-neutral-600">
							Switched off: it sends and receives no mail. Everything else is kept.
						</p>
					)}
					{switchProblem && (
						<p role="alert" className="text-sm text-red-600">
							{switchProblem}
						</p>
					)}

					<div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs">
						{auth &&
							dnsAuthRecords.map((record, index) => (
								<Fragment key={record}>
									{index > 0 && <span className="text-neutral-300">|</span>}
									<span
										className="flex items-center gap-1 text-neutral-500"
										title={`${record.toUpperCase()} · ${getDnsAuthStatusLabel(auth[record])}`}
									>
										<span className="uppercase">{record}</span>
										<StatusIcon ok={auth[record] === "ok"} className="h-3.5 w-3.5" />
									</span>
								</Fragment>
							))}
						<span className="flex-1" />
						<button
							type="button"
							onClick={() => onToggleDns(item.id)}
							className="flex cursor-pointer items-center gap-0.5 text-xs text-blue-600 hover:text-blue-800"
						>
							{expanded ? (
								<>
									Hide details <ChevronRight className="h-3 w-3 rtl:-scale-x-100" />
								</>
							) : (
								<>
									Show details <ChevronDown className="h-3 w-3" />
								</>
							)}
						</button>
					</div>
				</div>
			</div>

			{expanded &&
				(dnsDetails ? (
					<DomainDnsDetails
						domain={item}
						dns={dnsDetails}
						managesDns={managesDns}
						onSendingProviderChange={onSendingProviderChange}
						sendingProviderBusy={sendingProviderBusy}
						sendingProviderMessage={sendingProviderMessage}
						onReceivingProviderChange={onReceivingProviderChange}
						receivingProviderBusy={receivingProviderBusy}
						receivingProviderMessage={receivingProviderMessage}
						onDnsChanged={onDnsChanged}
						onSetup={onSetup}
						setupRecord={setupRecord}
						setupStatus={setupStatus}
					/>
				) : dnsError ? (
					<div role="alert" className="px-4 pb-4 pt-4 text-sm text-red-600 sm:px-5 sm:pb-5">
						{dnsError}
					</div>
				) : dnsLoading ? (
					<DomainDnsSkeleton />
				) : null)}

			{remove.isError && remove.variables === item.id && (
				<div role="alert" className="px-4 pb-4 pt-4 text-sm text-red-600 sm:px-5 sm:pb-5">
					{remove.error?.message}
				</div>
			)}

			<DomainSwitch
				item={item}
				busy={switching}
				describedBy={off ? noteId : undefined}
				onChange={(enabled, returnFocus) => onSwitch(item, enabled, returnFocus)}
			/>

			<DropdownMenu.Root>
				<DropdownMenu.Trigger asChild>
					<Button
						variant="ghost"
						size="sm"
						className="absolute end-3 top-3 h-11 w-11 p-0"
						disabled={remove.isPending}
						aria-label={`Actions for ${item.hostname}`}
					>
						<MoreVertical className="h-4 w-4" />
					</Button>
				</DropdownMenu.Trigger>
				<DropdownMenu.Portal>
					<DropdownMenu.Content
						align="end"
						sideOffset={6}
						className="z-50 min-w-40 rounded-lg border border-neutral-200 bg-white p-1 text-sm shadow-lg"
					>
						<DropdownMenu.Item
							disabled={remove.isPending}
							onSelect={async () => {
								// Removing a domain deletes its mailboxes (and all their mail)
								// and can disable Email Routing on the zone, so require the hostname.
								const confirmed = await requestConfirmation({
									title: `Remove ${item.hostname}?`,
									description:
										"This permanently deletes every mailbox on this domain, including all their messages and attachments, removes its Cloudflare email routing and sending setup, and turns off Email Routing for the zone when no other domain uses it. Resend or Amazon SES configuration is left in place. This cannot be undone.",
									confirmLabel: "Remove domain",
									typedConfirmation: item.hostname,
								});
								if (!confirmed) return;
								remove.mutate(item.id);
							}}
							className="flex cursor-pointer items-center gap-2 rounded-md px-3 py-2 text-red-600 outline-none hover:bg-red-50 focus:bg-red-50 data-[disabled]:pointer-events-none data-[disabled]:opacity-50"
						>
							<Trash2 className="h-4 w-4" />
							Remove domain
						</DropdownMenu.Item>
					</DropdownMenu.Content>
				</DropdownMenu.Portal>
			</DropdownMenu.Root>
		</ListRow>
	);
}
