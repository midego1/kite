import { authFetch } from "@/lib/auth/client";
import type { MxRecordView } from "@/lib/domains/mx-conflict-types";
import type {
	AddedDomainRouting,
	CatchAllConflict,
	DomainConflictAnswer,
	RoutingActionView,
} from "@/lib/domains/catch-all-types";
import { catchAllQuestion, keptRulesNote } from "@/lib/domains/catch-all-utils";
import { showLastingProblem } from "@/components/lasting-problem-toast";
import { requestConfirmation } from "@/components/ui/confirm-dialog-utils";

/** A rejected response that keeps its parsed body, for callers that need more than `error`. */
export class ApiError extends Error {
	constructor(
		message: string,
		readonly status: number,
		readonly data: unknown,
	) {
		super(message);
		this.name = "ApiError";
	}
}

export async function requestJson<T>(url: string, method: string, body?: unknown): Promise<T> {
	const response = await authFetch(url, {
		method,
		headers: { "Content-Type": "application/json" },
		body: body === undefined ? undefined : JSON.stringify(body),
		cache: "no-store",
	});
	const data = (await response.json()) as T & { error?: string };
	if (!response.ok) throw new ApiError(data.error ?? "Request failed", response.status, data);
	return data;
}

export const postJson = <T>(url: string, method: string, body: unknown) => requestJson<T>(url, method, body);

type AddResponse = { error?: string } & DomainConflictAnswer;
type SetupResponse = { error?: string; code?: string; records?: MxRecordView[]; keptAddresses?: string[] };

/** Asks whether the other service's MX records may be replaced, listing each exactly as Cloudflare gives it. */
function askToReplaceMx(
	reason: string | undefined,
	records: MxRecordView[],
	options: { changed?: boolean; returnFocus?: () => void } = {},
): Promise<boolean> {
	const list = records.map((record) => `  ${record.priority} ${record.content}`).join("\n");
	return requestConfirmation({
		title: options.changed ? "The MX records have changed. Replace these?" : "Replace the existing MX records?",
		description: `${reason ?? "Other MX records exist for this domain."}\n\n${list}\n\nMail will stop going to the current service.`,
		confirmLabel: "Replace records",
		returnFocus: options.returnFocus,
	});
}

/** Whether a response is a 409 MX_CONFLICT the user agreed to resolve by replacing the listed MX records. */
export async function confirmMxReplacement(response: Response, data: SetupResponse): Promise<boolean> {
	if (response.status !== 409 || data.code !== "MX_CONFLICT") return false;
	return askToReplaceMx(data.error, data.records ?? []);
}

/** Asks whether the zone's catch-all may be replaced, saying what it does now and what stays as it is. */
function askToReplaceCatchAll(
	conflict: CatchAllConflict,
	options: { changed: boolean; returnFocus?: () => void },
): Promise<boolean> {
	const question = catchAllQuestion(conflict);
	const indented = (lines: string[]) => lines.map((line) => `  ${line}`).join("\n");
	const parts = [question.now, indented([question.action]), question.then];
	if (question.rulesIntro) parts.push(`${question.rulesIntro}\n${indented(question.rules)}`);
	return requestConfirmation({
		title: options.changed ? "The catch-all has changed. Replace this one?" : "Replace the existing catch-all?",
		description: parts.join("\n\n"),
		confirmLabel: "Replace catch-all",
		returnFocus: options.returnFocus,
	});
}

/**
 * Adds a domain. When another mail service's MX records or the zone's own catch-all are in the way the server refuses
 * and says what is there; the add is sent again with exactly what was confirmed, and the question returns when that
 * changed in between. Returns false when the user declined, and then nothing was changed.
 */
export async function addDomain(
	body: Record<string, unknown>,
	returnFocus?: () => void,
): Promise<AddedDomainRouting | false> {
	let confirmedMxRecords: MxRecordView[] | undefined;
	let confirmedCatchAll: RoutingActionView[] | undefined;
	for (;;) {
		try {
			return await postJson<AddedDomainRouting>("/api/domains", "POST", {
				...body,
				confirmedMxRecords,
				confirmedCatchAll,
			});
		} catch (error) {
			const data = error instanceof ApiError ? (error.data as AddResponse) : null;
			if (data?.code === "MX_CONFLICT" && data.records?.length) {
				const changed = confirmedMxRecords !== undefined;
				if (!(await askToReplaceMx(data.error, data.records, { changed, returnFocus }))) return false;
				confirmedMxRecords = data.records;
			} else if (data?.code === "CATCH_ALL_CONFLICT" && data.catchAll) {
				const changed = confirmedCatchAll !== undefined;
				if (!(await askToReplaceCatchAll(data as CatchAllConflict, { changed, returnFocus }))) return false;
				confirmedCatchAll = data.catchAll;
			} else throw error;
		}
	}
}

/**
 * Runs a receiving provider's setup. Other MX records would shadow the new one,
 * so the server refuses (409) until the user agrees to replace them.
 * Returns false when the user declined.
 */
export async function runReceivingSetup(domainId: string, provider: "cloudflare" | "resend" | "ses"): Promise<boolean> {
	const call = async (replaceMx: boolean) => {
		const response = await authFetch(`/api/domains/${domainId}/receiving/${provider}`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ replaceMx }),
		});
		return { response, data: (await response.json()) as SetupResponse };
	};
	let { response, data } = await call(false);
	if (response.status === 409 && data.code === "MX_CONFLICT") {
		if (!(await confirmMxReplacement(response, data))) return false;
		({ response, data } = await call(true));
	}
	if (!response.ok) throw new Error(data.error ?? "Setup failed");
	const note = keptRulesNote(data.keptAddresses);
	if (note) showLastingProblem(note, { warning: true });
	return true;
}
