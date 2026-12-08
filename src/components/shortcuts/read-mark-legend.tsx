"use client";

import { GlassReadMark } from "@/components/messages/glass-read-mark";
import { readMarkLabel } from "@/components/messages/glass-row-utils";
import { useT } from "@/lib/i18n/use-t";

/** The glass help dialog's second column: what the disc in front of a conversation means. */
export function ReadMarkLegend() {
	const t = useT();
	// The words each mark is given in the list, so the legend and a screen reader say the same.
	const marks = [
		{ unread: 0, total: 1 },
		{ unread: 1, total: 4 },
		{ unread: 2, total: 4 },
		{ unread: 1, total: 1 },
	].map((mark) => ({ ...mark, label: readMarkLabel(mark.unread, mark.total) }));
	return (
		<section className="space-y-3" data-help-marks="">
			<h3 className="text-sm font-bold">{t("Read marks")}</h3>
			<p className="text-sm text-neutral-500">
				{t("The disc in front of each conversation shows how much of it you have not read yet.")}
			</p>
			<ul className="space-y-2">
				{marks.map((mark) => (
					<li key={mark.label} className="flex items-center gap-2.5 text-sm text-neutral-700">
						<GlassReadMark unread={mark.unread} total={mark.total} />
						<span>{mark.label}</span>
					</li>
				))}
			</ul>
		</section>
	);
}
