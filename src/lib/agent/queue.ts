import { isSearchEmbedMessage, processEmbeddingBatch } from "@/lib/semantic/indexer";
import { processAgentTriageJob } from "./auto-read/process";
import { isAssistantEmailQueueMessage, processAssistantEmailRequest } from "./email/process";
import { processLineSummaryJob } from "./summaries/line-job";
import { processAgentDraftJob } from "./jobs/utils";
import { dispatchAgentJob } from "./queue-utils";
import { isStyleBackfillMessage, processStyleBackfill } from "./writing-style";

/**
 * Runs an `agent.draft`, `agent.triage`, `agent.line_summary`, `agent.style_backfill`, `agent.assistant_email` or
 * `search.embed` queue body; false means the body is something else, such as an IMAP import. `final` says the queue will
 * not try this delivery again.
 */
export async function processAgentQueueMessage(
	env: CloudflareEnv,
	body: unknown,
	delivery: { final?: boolean } = {},
): Promise<boolean> {
	if (isStyleBackfillMessage(body)) {
		await processStyleBackfill(env, body);
		return true;
	}
	if (isAssistantEmailQueueMessage(body)) {
		await processAssistantEmailRequest(env, body.requestId, { ...delivery, leftBehind: body.leftBehind });
		return true;
	}
	if (isSearchEmbedMessage(body)) {
		await processEmbeddingBatch(env);
		return true;
	}
	return dispatchAgentJob(body, {
		draft: (jobId) => processAgentDraftJob(env, jobId),
		triage: (jobId) => processAgentTriageJob(env, jobId),
		line_summary: (jobId) => processLineSummaryJob(env, jobId),
	});
}
