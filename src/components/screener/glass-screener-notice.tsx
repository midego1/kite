"use client";

import { UserCheck } from "lucide-react";
import { GlassNotice } from "@/components/glass/kit/glass-notice";
import { useT } from "@/lib/i18n/use-t";
import type { ScreenerDecision } from "@/lib/screener/screener-types";

/** The Screener's question about a new sender, as a notice of the glass reader. */
export function GlassScreenerNotice({
	address,
	canManage,
	pending,
	onDecide,
}: {
	address: string;
	canManage: boolean;
	pending: boolean;
	onDecide: (decision: ScreenerDecision) => Promise<void>;
}) {
	const t = useT();
	return (
		<GlassNotice
			icon={UserCheck}
			term={t("New sender.")}
			role="region"
			aria-label={t("New sender")}
			actions={
				canManage && (
					<>
						<button type="button" className="glass-btn" disabled={pending} onClick={() => void onDecide("approved")}>
							{t("Approve")}
						</button>
						<button type="button" className="glass-btn" disabled={pending} onClick={() => void onDecide("denied")}>
							{t("Deny")}
						</button>
					</>
				)
			}
		>
			{/* The isolates keep a right-to-left address from reordering the sentence around it. */}
			{t("{address} has not written to this mailbox before.", { address: `⁨${address}⁩` })}{" "}
			{canManage
				? t("Approve them to let their mail into the Inbox, or deny them to block it.")
				: t("Someone with full access to this mailbox can approve or deny them.")}
		</GlassNotice>
	);
}
