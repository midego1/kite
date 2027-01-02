import type { CfDnsRecord } from "@/lib/cloudflare-api.types";
import type { MxRecordView, MxReplacement } from "./mx-conflict-types";

/** Thrown when other mail servers' MX records would shadow the one being added. */
export class MxConflictError extends Error {
	readonly code = "MX_CONFLICT";
	constructor(
		readonly records: MxRecordView[],
		message = "This domain has MX records for another mail service. Replace them to receive mail here.",
		/** False when agreeing to replace them is not on offer, so nobody is asked a question that leads nowhere. */
		readonly replaceable = true,
	) {
		super(message);
	}
}

/** The records as a person is shown them: content and priority exactly as Cloudflare answered. */
export function mxRecordViews(records: CfDnsRecord[]): MxRecordView[] {
	return records.map((record) => ({ content: record.content ?? "", priority: record.priority ?? 0 }));
}

const sortedKeys = (records: MxRecordView[]) =>
	records.map((record) => `${record.priority} ${record.content}`).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));

/**
 * Whether the records there now may be deleted. A list counts only while it is exactly what is there: one record more,
 * less or different means that nobody has agreed to this.
 */
export function mayReplaceMx(records: CfDnsRecord[], replacement: MxReplacement | undefined): boolean {
	if (typeof replacement === "boolean" || !replacement) return replacement === true;
	const now = sortedKeys(mxRecordViews(records));
	const seen = sortedKeys(replacement);
	return now.length === seen.length && now.every((key, index) => key === seen[index]);
}
