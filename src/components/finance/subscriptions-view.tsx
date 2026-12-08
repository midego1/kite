"use client";

import { useState, type ComponentProps, type ReactNode } from "react";
import { useRouter, useSearchParams } from "next/navigation";
import { ChevronDown, Plus, Receipt, Settings, WalletCards } from "lucide-react";
import { useStaleCommandCenterCards } from "@/components/command-center/use-card-query";
import { mobilePrimaryActionClass, mobileScrollClearsFloatingActionClass } from "@/components/page-header-utils";
import { Button } from "@/components/ui/button";
import { Select } from "@/components/ui/select";
import { useT } from "@/lib/i18n/use-t";
import { cn } from "@/lib/utils";
import { FinanceTabs, financeTabOf } from "./finance-tabs";
import { PaymentsView } from "./payments-view";
import { SubscriptionDialog } from "./subscription-dialog";
import { SubscriptionDrawer } from "./subscription-drawer";
import { SubscriptionRow } from "./subscription-row";
import { SubscriptionTotals } from "./subscription-totals";
import type { StatusFilter, SubscriptionGroups, SubscriptionItem } from "./subscriptions-types";
import { groupSubscriptions, visibleSections } from "./subscriptions-utils";
import { useSubscriptionDetail, useSubscriptionList, viewerLocale, viewerToday } from "./use-subscriptions";
import { EmptyState, PanelHeader } from "@/components/ui/page";
import { CARD_CLASS } from "@/components/ui/page-utils";
import { ReceiptSettingsDialog } from "./receipt-settings-dialog";

const FILTERS: { value: StatusFilter; label: string }[] = [
	{ value: "current", label: "Active and trials" },
	{ value: "ended", label: "Cancelled and expired" },
	{ value: "all", label: "All" },
];

function Section({ id, title, count, children }: { id: string; title: string; count: number; children: ReactNode }) {
	return (
		<section aria-labelledby={`finance-section-${id}`} data-finance-section={id}>
			<h2 id={`finance-section-${id}`} className="money-label mb-2 px-1 text-xs font-medium text-neutral-500">
				{title} <span className="font-normal text-neutral-500">{count}</span>
			</h2>
			<ul className={`divide-y divide-neutral-200 overflow-hidden ${CARD_CLASS}`}>{children}</ul>
		</section>
	);
}

type RowProps = Omit<ComponentProps<typeof SubscriptionRow>, "item" | "reason">;

/** "Cancelled and expired", collapsed unless the filter shows only those rows. */
function EndedSection({
	items,
	filter,
	rowProps,
}: {
	items: SubscriptionItem[];
	filter: StatusFilter;
	rowProps: RowProps;
}) {
	const [open, setOpen] = useState(false);
	if (items.length === 0) return null;
	const expanded = filter === "ended" || open;
	return (
		<section aria-labelledby="finance-section-ended" data-finance-section="ended">
			<h2 id="finance-section-ended" className="mb-2 px-1">
				<button
					type="button"
					aria-expanded={expanded}
					disabled={filter === "ended"}
					onClick={() => setOpen((current) => !current)}
					className="money-label flex items-center gap-1 rounded text-xs font-medium text-neutral-500 hover:text-neutral-900 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-600"
				>
					<ChevronDown aria-hidden className={cn("h-4 w-4 transition-transform", !expanded && "-rotate-90")} />
					Cancelled and expired <span className="font-normal text-neutral-500">{items.length}</span>
				</button>
			</h2>
			{expanded && (
				<ul className={`divide-y divide-neutral-200 overflow-hidden ${CARD_CLASS}`}>
					{items.map((item) => (
						<SubscriptionRow key={item.id} item={item} {...rowProps} />
					))}
				</ul>
			)}
		</section>
	);
}

function SubscriptionSections({
	items,
	groups,
	filter,
	rowProps,
}: {
	items: SubscriptionItem[];
	groups: SubscriptionGroups;
	filter: StatusFilter;
	rowProps: RowProps;
}) {
	const shown = visibleSections(filter);
	const currentCount = groups.attention.length + groups.upcoming.length + groups.noDate.length;
	return (
		<>
			{shown.current && groups.attention.length > 0 && (
				<Section id="attention" title="Needs attention" count={groups.attention.length}>
					{groups.attention.map(({ item, reason }) => (
						<SubscriptionRow key={item.id} item={item} reason={reason} {...rowProps} />
					))}
				</Section>
			)}
			{shown.current && groups.upcoming.length > 0 && (
				<Section id="upcoming" title="Upcoming renewals" count={groups.upcoming.length}>
					{groups.upcoming.map((item) => (
						<SubscriptionRow key={item.id} item={item} {...rowProps} />
					))}
				</Section>
			)}
			{shown.current && groups.noDate.length > 0 && (
				<Section id="no-date" title="No date" count={groups.noDate.length}>
					{groups.noDate.map((item) => (
						<SubscriptionRow key={item.id} item={item} {...rowProps} />
					))}
				</Section>
			)}
			{filter === "current" && currentCount === 0 && items.length > 0 && (
				<p className="text-sm text-neutral-600">No active subscriptions or trials.</p>
			)}
			{shown.ended && <EndedSection items={groups.ended} filter={filter} rowProps={rowProps} />}
			{filter === "ended" && groups.ended.length === 0 && items.length > 0 && (
				<p className="text-sm text-neutral-600">No cancelled or expired subscriptions.</p>
			)}
		</>
	);
}

/**
 * The Money Watch page. Subscriptions: totals, Needs attention, upcoming renewals, rows without a date and ended
 * rows. Payments (`?tab=payments`): the payments found in mail, with month totals.
 */
export function SubscriptionsView() {
	const t = useT();
	const router = useRouter();
	const params = useSearchParams();
	const tab = financeTabOf(params.get("tab"));
	const openId = params.get("subscription");
	const adding = params.get("add") === "1";
	const { list, error, version, reload } = useSubscriptionList();
	// Rows changed here show in the command center's Money Watch card the next time it appears.
	useStaleCommandCenterCards();
	const drawer = useSubscriptionDetail(openId, version);
	const [filter, setFilter] = useState<StatusFilter>("all");
	// undefined: closed; null: adding a new row; a row: editing it.
	const [editing, setEditing] = useState<SubscriptionItem | null | undefined>(undefined);
	const [today] = useState(viewerToday);
	const [locale] = useState(viewerLocale);
	const [receiptSettingsOpen, setReceiptSettingsOpen] = useState(false);

	const items = list?.subscriptions ?? [];
	const groups = groupSubscriptions(items, today);
	const dialogOpen = adding || editing !== undefined;
	const rowProps = {
		today,
		locale,
		onOpen: (id: string) => router.push(`/finance?subscription=${encodeURIComponent(id)}`, { scroll: false }),
		onEdit: (item: SubscriptionItem) => setEditing(item),
		onChanged: reload,
	};

	return (
		<div className="flex min-h-full flex-col" data-finance-page>
			<PanelHeader
				icon={tab === "payments" ? Receipt : WalletCards}
				title={tab === "payments" ? t("Payments") : "Subscriptions"}
				actions={
					<>
						{tab === "subscriptions" && (
							<>
								<Select
									aria-label="Show"
									containerClassName="flex h-8 text-sm"
									value={filter}
									onChange={(event) => setFilter(event.target.value as StatusFilter)}
								>
									{FILTERS.map((option) => (
										<option key={option.value} value={option.value}>
											{option.label}
										</option>
									))}
								</Select>
								<Button type="button" size="sm" className="h-8 text-sm max-md:hidden" onClick={() => setEditing(null)}>
									<Plus aria-hidden className="h-4 w-4" />
									Add subscription
								</Button>
							</>
						)}
						<Button
							type="button"
							variant="outline"
							size="sm"
							className="h-8 w-8 p-0"
							aria-label={t("Keep receipts")}
							onClick={() => setReceiptSettingsOpen(true)}
						>
							<Settings aria-hidden className="h-4 w-4" />
						</Button>
					</>
				}
			/>
			<FinanceTabs active={tab} />
			<ReceiptSettingsDialog open={receiptSettingsOpen} onOpenChange={setReceiptSettingsOpen} />
			{/* On phones the button floats over the page, outside the sticky title bar so no layer covers it. */}
			{tab === "subscriptions" && (
				<Button type="button" className={cn("md:hidden", mobilePrimaryActionClass)} onClick={() => setEditing(null)}>
					<Plus aria-hidden className="h-4 w-4" />
					Add subscription
				</Button>
			)}
			<div
				className={cn("mx-auto w-full max-w-4xl space-y-6 px-4 py-6 md:px-8", mobileScrollClearsFloatingActionClass)}
			>
				{tab === "payments" && <PaymentsView />}
				{tab === "subscriptions" && error && (
					<p role="alert" className="text-sm text-red-600">
						{error}
					</p>
				)}
				{tab === "subscriptions" && list?.migrationPending && (
					<p className={`${CARD_CLASS} p-5 text-sm text-neutral-600`}>
						The database update for Money Watch has not been applied yet.
					</p>
				)}
				{tab === "subscriptions" && list && !list.migrationPending && (
					<>
						<SubscriptionTotals totals={list.totals} items={items} locale={locale} />
						{items.length === 0 && (
							<EmptyState
								icon={WalletCards}
								title="No subscriptions yet"
								description="Money Watch lists the subscriptions you track here, with their renewals and documents. Track one from a receipt, or add it by hand."
							/>
						)}
						<SubscriptionSections items={items} groups={groups} filter={filter} rowProps={rowProps} />
					</>
				)}

				<SubscriptionDrawer
					state={drawer}
					today={today}
					locale={locale}
					onClose={() => router.replace("/finance", { scroll: false })}
					onEdit={(item) => setEditing(item)}
					onChanged={reload}
				/>
				<SubscriptionDialog
					item={adding ? null : (editing ?? null)}
					open={dialogOpen}
					onOpenChange={(open) => {
						if (open) return;
						setEditing(undefined);
						if (adding) router.replace(openId ? `/finance?subscription=${encodeURIComponent(openId)}` : "/finance");
					}}
					onChanged={reload}
				/>
			</div>
		</div>
	);
}
