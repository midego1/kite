"use client";

import type { ReactNode } from "react";
import { useT } from "@/lib/i18n/use-t";

/**
 * The open message's header in the glass reader: From, To and Date as a definition list with a narrow label column,
 * and the message's own actions at the end of the first line.
 */
export function GlassMessageHead({
	from,
	to,
	cc,
	bcc,
	date,
	aside,
}: {
	from: ReactNode;
	to: ReactNode;
	cc: ReactNode;
	bcc: ReactNode;
	date: ReactNode;
	aside: ReactNode;
}) {
	const t = useT();
	const rows = [
		{ id: "from", label: t("From"), value: from },
		{ id: "to", label: t("To"), value: to },
		{ id: "cc", label: t("Cc"), value: cc },
		{ id: "bcc", label: t("Bcc"), value: bcc },
		{ id: "date", label: t("Date"), value: date },
	].filter((row) => row.value);
	return (
		<div className="glass-msg-head">
			<dl>
				{rows.map((row) => (
					<div key={row.id} data-head-row={row.id}>
						<dt>{row.label}</dt>
						<dd>{row.value}</dd>
					</div>
				))}
			</dl>
			<div className="glass-msg-aside">{aside}</div>
		</div>
	);
}
