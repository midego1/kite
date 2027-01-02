import { AlertTriangle } from "lucide-react";
import type { ReactNode } from "react";
import type { CatchAllConflict, RulesElsewhere } from "@/lib/domains/catch-all-types";
import { catchAllQuestion, ruleLines, WAKING_RULES_INTRO } from "@/lib/domains/catch-all-utils";
import type { MxRecordView } from "@/lib/domains/mx-conflict-types";

/** What the setup pages ask before they replace something at Cloudflare; `children` is the control that agrees to it. */
function ConflictNotice({ notice, children }: { notice: ReactNode; children?: ReactNode }) {
	return (
		<div className="auth-caution space-y-3 rounded-lg border border-[#f59e0b]/25 bg-[#f59e0b]/10 text-[#8a4b0a] dark:text-[#d4a35a] px-4 py-4">
			<div role="alert" className="flex items-start gap-3">
				<AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
				<div className="min-w-0 space-y-2 text-sm leading-6 [overflow-wrap:anywhere]">{notice}</div>
			</div>
			{children}
		</div>
	);
}

/** Another mail service's MX records, exactly as Cloudflare gives them. */
export function MxRecordsNotice({
	records,
	changed,
	children,
}: {
	records: MxRecordView[];
	changed: boolean;
	children: ReactNode;
}) {
	return (
		<ConflictNotice
			notice={
				<>
					{changed && <p className="font-medium">The MX records have changed. These are there now.</p>}
					<p>
						These MX records deliver mail to another provider. Continuing deletes them and replaces them with Cloudflare
						Email Routing, so the previous provider will stop receiving mail.
					</p>
					<ul aria-label="Existing MX records">
						{records.map((record, index) => (
							<li key={index}>
								{record.priority} {record.content}
							</li>
						))}
					</ul>
				</>
			}
		>
			{children}
		</ConflictNotice>
	);
}

function RuleList({ lines }: { lines: string[] }) {
	return (
		<ul aria-label="Addresses with a rule of their own">
			{lines.map((line, index) => (
				<li key={index}>{line}</li>
			))}
		</ul>
	);
}

/** Old rules that start sending mail elsewhere again once the add turns Email Routing on; there is nothing to agree to. */
export function WakingRulesNotice({ found }: { found: RulesElsewhere }) {
	return (
		<ConflictNotice
			notice={
				<>
					<p>{WAKING_RULES_INTRO}</p>
					<RuleList lines={ruleLines(found)} />
				</>
			}
		/>
	);
}

/** What the setup pages say once the domain is added: addresses whose mail Kite does not get. */
export function AddedDomainNotice({ notes }: { notes: string[] }) {
	if (notes.length === 0) return null;
	return (
		<ConflictNotice
			notice={notes.map((note) => (
				<p key={note} className="whitespace-pre-line">
					{note}
				</p>
			))}
		/>
	);
}

/** What the domain's catch-all does now, and the addresses whose own rule stays. */
export function CatchAllNotice({
	conflict,
	changed,
	children,
}: {
	conflict: CatchAllConflict;
	changed: boolean;
	children: ReactNode;
}) {
	const question = catchAllQuestion(conflict);
	return (
		<ConflictNotice
			notice={
				<>
					{changed && <p className="font-medium">The catch-all has changed. This is what it does now.</p>}
					<p>{question.now}</p>
					<p className="font-medium">{question.action}</p>
					<p>{question.then}</p>
					{question.rulesIntro && (
						<>
							<p>{question.rulesIntro}</p>
							<RuleList lines={question.rules} />
						</>
					)}
				</>
			}
		>
			{children}
		</ConflictNotice>
	);
}
