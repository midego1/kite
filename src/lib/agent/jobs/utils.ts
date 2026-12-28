import type { LanguageModelUsage } from "ai";
import { and, desc, eq, gt, gte, or, sql } from "drizzle-orm";
import { getDb } from "@/db";
import { agentDraftMetadata, agentJobs, mailboxAgentSettings, mailboxes, messages, users } from "@/db/schema";
import { readMailboxAgentSettingsRow } from "../auto-read/mailbox-settings";
import {
	buildModelCallOptions,
	callWithCutOffRetry,
	ModelOutputTruncatedError,
	outputBudgetOf,
	usableText,
} from "../auto-read/model-call-utils";
import { personalInstructionsFor } from "../user-ai-settings";
import { styleDescriptionFor } from "../writing-style";
import { getMailboxAccessLevel } from "@/lib/mailboxes/access";
import { normalizeEmailAddress } from "@/lib/email/address";
import { newId } from "@/lib/ids";
import { getAgentModel } from "../model";
import { getAgentEnabled, getAgentProviderConfig } from "../provider";
import { recordAiUsage } from "@/lib/ai/usage";
import { claimAgentJob, failAndRequeueAgentJob, skipAgentJob } from "./lease";
import { runEmailTool } from "../tools";
import { notifyUsersOfNewMessage } from "@/lib/realtime/utils";
import { getMailboxDomainAddresses } from "@/lib/mailboxes/domain-addresses";
import { isAutomaticMessage } from "../auto-read/facts-utils";
import { generateReplyDraft, loadDraftThread } from "./draft-generation";
import { isCleanDraftBody } from "./draft-prompt-utils";
import { traceAiError } from "../ai-errors";
import { UnusableAnswerError, classifyAiError } from "../ai-error-utils";
import { InteractiveModelRefusedError } from "../interactive-model";
import { externalProviderRefused } from "../external-provider";
import { mailboxAiOff } from "../mailbox-ai";
import { MAILBOX_AI_OFF_REASON, MailboxAiOffError } from "../mailbox-ai-utils";

export type AgentDraftQueueMessage = { kind: "agent.draft"; jobId: string };

type DraftJob = { id: string; mailboxId: string };
type DraftSelection = NonNullable<Awaited<ReturnType<typeof getAgentModel>>>;

/**
 * Writes the legacy auto-draft and records a usage row per request once its outcome is known: answered, failed with
 * the shared error code, or unusable when the draft is not clean; a cut-off first answer gets its own `cut_off` row
 * before the one retry. This job is not reserved against the daily caps.
 */
async function generateRecordedDraft(
	env: CloudflareEnv,
	job: DraftJob,
	selection: DraftSelection,
	input: Omit<Parameters<typeof generateReplyDraft>[0], "onUsage" | "maxOutputTokens" | "providerOptions">,
): Promise<string> {
	const trace = { feature: "auto_draft" as const, model: selection.modelId, provider: selection.provider };
	// The same thinking choice as every automatic request: a Claude 5 model would otherwise think through the budget.
	const options = buildModelCallOptions({
		provider: selection.providerKind,
		preset: selection.preset,
		kind: "draft",
		modelId: selection.modelId,
		reasoningEffort: selection.reasoningEffort,
	});
	let sent = options;
	let startedAt = Date.now();
	let usage: LanguageModelUsage | undefined;
	let finishReason: string | null = null;
	const record = (errorCode?: string) =>
		recordAiUsage({
			env,
			details: selection,
			usage,
			source: "auto_draft",
			mailboxId: job.mailboxId,
			jobId: job.id,
			durationMs: Date.now() - startedAt,
			finishReason,
			failure: errorCode ? { errorCode } : null,
		});
	let generated: Awaited<ReturnType<typeof generateReplyDraft>>;
	try {
		// A cut-off draft is recorded as such and asked once more with double the budget, in a row of its own.
		const answer = await callWithCutOffRetry(
			options,
			(current) =>
				generateReplyDraft({
					...input,
					maxOutputTokens: current.maxOutputTokens,
					providerOptions: current.providerOptions,
					onUsage: async (reported, reason) => {
						usage = reported;
						finishReason = reason;
					},
				}),
			async (first, cut) => {
				// The retry is a new request: with the assistant, the mailbox's AI or the opt-in turned off since, the
				// cut-off answer is the outcome.
				const refused =
					!(await getAgentEnabled(env)) ||
					(await mailboxAiOff(env, job.mailboxId)) ||
					(await externalProviderRefused(env, selection.providerKind));
				if (refused) throw new ModelOutputTruncatedError(outputBudgetOf(cut, first));
				await record("cut_off");
				usage = undefined;
				finishReason = null;
				startedAt = Date.now();
			},
		);
		generated = answer.result;
		sent = answer.sent;
	} catch (error) {
		await record(classifyAiError(error).code);
		throw traceAiError(error, trace);
	}
	const body = usableText(generated);
	// A draft that ran out of tokens ends mid-sentence: refused like Write with Kite's, its usage still counted.
	if (generated.finishReason === "length") {
		finishReason = "length";
		await record("cut_off");
		throw traceAiError(new ModelOutputTruncatedError(outputBudgetOf(sent, generated)), trace);
	}
	if (!isCleanDraftBody(body)) {
		await record("unusable_answer");
		throw traceAiError(new UnusableAnswerError("it was not a clean draft"), trace);
	}
	await record();
	return body;
}

/**
 * Whether an auto-draft could reach a model: the assistant is on and an external provider is allowed. Otherwise
 * every job would only be skipped, so none is queued and Activity is not filled until the provider is allowed.
 */
async function autoDraftModelAllowed(env: CloudflareEnv) {
	if (!(await getAgentEnabled(env))) return false;
	return !(await externalProviderRefused(env, (await getAgentProviderConfig(env)).provider));
}

export async function scheduleAutoDraft(
	env: CloudflareEnv,
	input: {
		mailboxId: string;
		sourceMessageId: string;
		ownerUserId: string;
		sender: string;
		headers?: Record<string, string>;
		status: string;
		folderId: string | null;
		spamVerdict?: string | null;
		spamAnalysisError?: string | null;
	},
) {
	if (
		input.status !== "received" ||
		input.folderId ||
		input.spamAnalysisError ||
		(input.spamVerdict && input.spamVerdict !== "inbox") ||
		isAutomaticMessage(input.sender, input.headers)
	)
		return;
	if (!(await autoDraftModelAllowed(env))) return;
	const db = getDb(env);
	const settings = await readMailboxAgentSettingsRow(db, input.mailboxId);
	const [mailbox] = await db.select().from(mailboxes).where(eq(mailboxes.id, input.mailboxId)).limit(1);
	if (mailbox && (await getMailboxDomainAddresses(db, mailbox)).includes(normalizeEmailAddress(input.sender))) return;
	if (!settings?.autoDraftEnabled || mailbox?.autoReplyEnabled) return;
	const reviewerUserId = settings.reviewerUserId || input.ownerUserId;
	const [reviewer] = await db.select().from(users).where(eq(users.id, reviewerUserId)).limit(1);
	if (!reviewer || reviewer.disabled || !(await getMailboxAccessLevel(db, reviewer, input.mailboxId))?.canSendOnBehalf)
		return;
	const jobId = newId("ajob");
	await db
		.insert(agentJobs)
		.values({ id: jobId, mailboxId: input.mailboxId, sourceMessageId: input.sourceMessageId, reviewerUserId })
		.onConflictDoNothing();
	const [job] = await db
		.select({ id: agentJobs.id, status: agentJobs.status })
		.from(agentJobs)
		.where(
			and(
				eq(agentJobs.mailboxId, input.mailboxId),
				eq(agentJobs.sourceMessageId, input.sourceMessageId),
				eq(agentJobs.kind, "draft"),
			),
		)
		.limit(1);
	if (job?.status === "pending") await env.AGENT_QUEUE?.send({ kind: "agent.draft", jobId: job.id });
}

export async function processAgentDraftJob(env: CloudflareEnv, jobId: string) {
	const db = getDb(env);
	const job = await claimAgentJob(db, jobId);
	if (job === "mailbox_busy") {
		await env.AGENT_QUEUE?.send({ kind: "agent.draft", jobId }, { delaySeconds: 5 });
		return;
	}
	if (!job) return;
	const skip = (reason: string) => skipAgentJob(db, jobId, reason);
	try {
		if (!(await getAgentEnabled(env))) return void (await skip("Assistant disabled"));
		// Checked when the job starts, so a job queued before the mailbox's AI was turned off never reads its mail.
		if (await mailboxAiOff(env, job.mailboxId)) return void (await skip(MAILBOX_AI_OFF_REASON));
		const settings = await readMailboxAgentSettingsRow(db, job.mailboxId);
		const [source] = await db.select().from(messages).where(eq(messages.id, job.sourceMessageId)).limit(1);
		const [reviewer] = await db.select().from(users).where(eq(users.id, job.reviewerUserId)).limit(1);
		if (!settings?.autoDraftEnabled || !source || source.status !== "received" || !reviewer || reviewer.disabled)
			return void (await skip("Settings, source, or reviewer changed"));
		if (!(await getMailboxAccessLevel(db, reviewer, job.mailboxId))?.canSendOnBehalf)
			return void (await skip("Reviewer lost send permission"));
		const [mailbox] = await db
			.select({ autoReplyEnabled: mailboxes.autoReplyEnabled })
			.from(mailboxes)
			.where(eq(mailboxes.id, job.mailboxId))
			.limit(1);
		if (mailbox?.autoReplyEnabled) return void (await skip("Out-of-office reply is enabled"));
		const since = new Date();
		since.setUTCHours(0, 0, 0, 0);
		const [usage] = await db
			.select({ count: sql<number>`count(*)` })
			.from(agentJobs)
			.where(
				and(
					eq(agentJobs.mailboxId, job.mailboxId),
					eq(agentJobs.kind, "draft"),
					eq(agentJobs.status, "completed"),
					gte(agentJobs.createdAt, since),
				),
			);
		if ((usage?.count ?? 0) >= settings.dailyLimit) return void (await skip("Daily draft limit reached"));
		const [already] = await db
			.select({ draftId: agentDraftMetadata.draftId })
			.from(agentDraftMetadata)
			.where(eq(agentDraftMetadata.sourceMessageId, source.id))
			.limit(1);
		if (already) {
			await db
				.update(agentJobs)
				.set({ status: "completed", draftId: already.draftId, leaseUntil: null, completedAt: new Date() })
				.where(eq(agentJobs.id, jobId));
			return;
		}
		const [newer] = source.threadId
			? await db
					.select({ id: messages.id })
					.from(messages)
					.where(
						and(
							eq(messages.mailboxId, job.mailboxId),
							eq(messages.threadId, source.threadId),
							gt(messages.createdAt, source.createdAt),
							or(
								eq(messages.direction, "inbound"),
								and(eq(messages.direction, "outbound"), eq(messages.status, "sent")),
							),
						),
					)
					.orderBy(desc(messages.createdAt))
					.limit(1)
			: [];
		if (newer) return void (await skip("A newer message or sent reply superseded this draft"));
		const selection = await getAgentModel(env, { mailboxId: job.mailboxId, modelId: settings.modelId });
		if (!selection) throw new InteractiveModelRefusedError("not_configured");
		// Automatic work like automatic reading: an external provider needs the primary admin's opt-in. Scheduling
		// already checks it; this catches the opt-in turned off, or the provider switched, while the job waited.
		if (await externalProviderRefused(env, selection.providerKind))
			return void (await skip("external_provider_not_allowed"));
		const body = await generateRecordedDraft(env, job, selection, {
			model: selection.model,
			instructions: settings.instructions,
			preferences: {
				mailboxDraft: settings.draftInstructions,
				personal: await personalInstructionsFor(db, reviewer),
				writingStyle: await styleDescriptionFor(db, reviewer.id, job.mailboxId),
			},
			thread: await loadDraftThread(env, job.mailboxId, source),
		});
		if (!(await getAgentEnabled(env))) return void (await skip("Assistant disabled during generation"));
		if (await mailboxAiOff(env, job.mailboxId)) return void (await skip(MAILBOX_AI_OFF_REASON));
		const [currentSettings] = await db
			.select({ autoDraftEnabled: mailboxAgentSettings.autoDraftEnabled })
			.from(mailboxAgentSettings)
			.where(eq(mailboxAgentSettings.mailboxId, job.mailboxId))
			.limit(1);
		if (!currentSettings?.autoDraftEnabled) return void (await skip("Auto-drafting was disabled during generation"));
		if (source.threadId) {
			const [latest] = await db
				.select({ id: messages.id })
				.from(messages)
				.where(
					and(
						eq(messages.mailboxId, job.mailboxId),
						eq(messages.threadId, source.threadId),
						gt(messages.createdAt, source.createdAt),
						or(eq(messages.direction, "inbound"), and(eq(messages.direction, "outbound"), eq(messages.status, "sent"))),
					),
				)
				.orderBy(desc(messages.createdAt))
				.limit(1);
			if (latest) return void (await skip("A newer message or sent reply arrived during generation"));
		}
		const result = (await runEmailTool(
			{ env, user: reviewer, mailboxId: job.mailboxId, origin: "auto" },
			"draft_reply",
			{ emailId: source.id, body, replyAll: false },
		)) as { draftId: string };
		await db
			.update(agentJobs)
			.set({ status: "completed", draftId: result.draftId, leaseUntil: null, completedAt: new Date() })
			.where(eq(agentJobs.id, jobId));
		await notifyUsersOfNewMessage(env, [reviewer.id], {
			type: "agent_draft",
			mailboxId: job.mailboxId,
			draftId: result.draftId,
		});
	} catch (error) {
		if (error instanceof MailboxAiOffError) return void (await skip(MAILBOX_AI_OFF_REASON));
		await failAndRequeueAgentJob(env, db, job, error);
	}
}
