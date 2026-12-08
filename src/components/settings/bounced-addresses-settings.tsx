"use client";

import { useEffect, useState } from "react";
import { MailX, Trash2 } from "lucide-react";
import { SectionRowSkeleton } from "@/components/page-skeletons";
import { forgetSuppressedRecipients } from "@/components/compose/use-suppressed-recipients";
import { Button } from "@/components/ui/button";
import { requestConfirmation } from "@/components/ui/confirm-dialog-utils";
import { List, ListRow } from "@/components/ui/list";
import { EmptyState, FormError, PageHeader } from "@/components/ui/page";
import { formatUserDate } from "@/lib/time/utils";
import {
	bouncedReason,
	loadBouncedAddresses,
	removeBouncedAddress,
	type BouncedAddress,
} from "./bounced-addresses-settings-utils";

/**
 * Settings → Bounced addresses: the addresses the user's mail bounced from or was reported as spam by, which Kite
 * asks about before sending to, each with **Remove**.
 */
export function BouncedAddressesSettings() {
	const [addresses, setAddresses] = useState<BouncedAddress[]>([]);
	const [loading, setLoading] = useState(true);
	// Only a successful answer on a migrated database can say the list is empty.
	const [listReady, setListReady] = useState(false);
	const [pending, setPending] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const [removingId, setRemovingId] = useState<string | null>(null);

	useEffect(() => {
		let cancelled = false;
		void loadBouncedAddresses()
			.then((loaded) => {
				if (cancelled) return;
				setAddresses(loaded.addresses);
				setPending(loaded.migrationPending);
				setListReady(!loaded.migrationPending);
			})
			.catch((cause) => {
				if (!cancelled) setError(cause instanceof Error ? cause.message : "Could not load bounced addresses");
			})
			.finally(() => {
				if (!cancelled) setLoading(false);
			});
		return () => {
			cancelled = true;
		};
	}, []);

	async function remove(entry: BouncedAddress) {
		if (
			!(await requestConfirmation({
				title: `Remove ${entry.address}?`,
				description: "Kite will send to this address again without asking first.",
				confirmLabel: "Remove",
			}))
		)
			return;
		setRemovingId(entry.id);
		setError(null);
		try {
			await removeBouncedAddress(entry.id);
			forgetSuppressedRecipients();
			setAddresses((current) => current.filter((item) => item.id !== entry.id));
		} catch (cause) {
			setError(cause instanceof Error ? cause.message : "Could not remove the address");
		} finally {
			setRemovingId(null);
		}
	}

	return (
		<div className="space-y-6">
			<PageHeader
				title="Bounced addresses"
				description="Addresses your mail bounced from or that reported your mail as spam. Kite asks before sending to them again; remove one when it works again."
			/>
			{error && <FormError>{error}</FormError>}
			{pending && (
				<p className="text-sm text-neutral-600">
					This list needs a database update first; an admin can apply it from the Admin overview.
				</p>
			)}
			<section className="space-y-3">
				{loading && <SectionRowSkeleton />}
				{listReady && addresses.length === 0 && (
					<EmptyState
						icon={MailX}
						title="No bounced addresses"
						description="When mail you send bounces for good or is reported as spam, the address appears here."
					/>
				)}
				{addresses.length > 0 && (
					<List>
						{addresses.map((entry) => (
							<ListRow key={entry.id} className="px-4 py-3" data-bounced-address={entry.address}>
								<span className="min-w-0 flex-1 space-y-1">
									<strong className="block truncate text-sm font-semibold text-neutral-900">{entry.address}</strong>
									<span className="block truncate text-sm text-neutral-500">
										{bouncedReason(entry)} · {formatUserDate(entry.updatedAt, { dateStyle: "short" })}
									</span>
								</span>
								<Button
									type="button"
									size="sm"
									variant="outline"
									disabled={removingId === entry.id}
									onClick={() => void remove(entry)}
								>
									<Trash2 className="h-4 w-4" />
									{removingId === entry.id ? "Removing…" : "Remove"}
								</Button>
							</ListRow>
						))}
					</List>
				)}
			</section>
		</div>
	);
}
