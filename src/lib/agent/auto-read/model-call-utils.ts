import type { JSONValue } from "ai";
import type { JsonSchemaObject } from "@/lib/modules/module-types";
import type { AgentModelRates, AgentProviderKind, AgentProviderPreset, AgentReasoningEffort } from "../provider-types";
import {
	CHAT_STEP_ANSWER_TOKENS,
	claudeThinkingDefault,
	CUT_OFF_RETRY_FACTOR,
	DRAFT_ANSWER_TOKENS,
	INTERACTIVE_THINKING_ROOM_TOKENS,
	knownToReason,
	THINKING_ROOM_TOKENS,
	TRIAGE_ANSWER_TOKENS,
	WORKERS_AI_RETRY_MAX_TOKENS,
	type AiOutputBudget,
	type AiThinkingSetting,
} from "../output-budget-utils";
import { parseAgentReasoningEffort } from "../reasoning-effort-utils";
import type { TriagePrompt, TriageResult } from "./triage-types";
import { buildTriageRepairPrompt, parseTriageOutput } from "./triage-utils";

/** The `name` given to `createOpenAICompatible`; its provider options are read from this key. */
export const COMPATIBLE_PROVIDER_NAME = "kite";

/**
 * `triage` and `draft` ask for one answer with thinking off where the model allows it; `chat` is a step of a turn
 * with tools (assistant chat, the assistant by email), where the model keeps thinking as its provider sets it and
 * the budget makes room for that.
 */
type ModelCallKind = "triage" | "draft" | "chat";

/** What active module extensions add to a triage request: extra output tokens and the merged provider schema. */
export type ModelCallExtension = {
	outputTokens: number;
	/** The provider schema with the `modules` fragments; null once a provider rejected `json_schema`. */
	schema: JsonSchemaObject | null;
};

export type ModelCallOptions = {
	provider: AgentProviderKind;
	preset: AgentProviderPreset;
	kind: ModelCallKind;
	/** The model the request goes to, which decides how a Claude model's thinking is set. */
	modelId: string | null;
	/** The request's own answer budget when it is not the kind's (a summary, a one-line summary, Write with Kite). */
	answerTokens?: number;
	/** The request's own thinking room when it is not `THINKING_ROOM_TOKENS` (requests a person waits for). */
	thinkingRoomTokens?: number;
	maxOutputTokens: number;
	providerOptions: Record<string, Record<string, JSONValue>>;
	/** The per-model reasoning effort hint the options were built from, if any. */
	reasoningEffort: AgentReasoningEffort | null;
	/** The effort actually sent, if any (Anthropic has no `minimal`; a model that always thinks gets `low`). */
	effort: string | null;
	/** How thinking is set: off, asked for with an effort, or left to the provider's default. */
	thinking: AiThinkingSetting;
	/** The part of `maxOutputTokens` added for thinking. */
	thinkingRoom: number;
	jsonMode: boolean;
	/** Only present for a triage request with active module extensions. */
	extension?: ModelCallExtension;
	/** The second try after a cut-off answer, with `CUT_OFF_RETRY_FACTOR` times the budget. */
	retried?: boolean;
	/** Anthropic refused the thinking or effort parameter once, so neither is sent again. */
	plainThinking?: boolean;
};

type ModelCallInput = {
	provider: AgentProviderKind;
	preset?: AgentProviderPreset;
	kind: ModelCallKind;
	modelId?: string | null;
	/** Replaces the kind's answer budget; the thinking room still comes on top, and a fallback keeps it. */
	answerTokens?: number;
	/** Replaces `THINKING_ROOM_TOKENS` as the room added when the request thinks; a fallback and the retry keep it. */
	thinkingRoomTokens?: number;
	/** The per-model hint saved with the provider settings (`rates[modelId].reasoningEffort`). */
	reasoningEffort?: unknown;
	extension?: ModelCallExtension;
};

type ModelCallSettings = Pick<
	ModelCallOptions,
	| "provider"
	| "preset"
	| "kind"
	| "modelId"
	| "answerTokens"
	| "thinkingRoomTokens"
	| "reasoningEffort"
	| "extension"
	| "retried"
	| "plainThinking"
>;

export type ModelCallResult = {
	text: string;
	finishReason: string;
	usage?: { outputTokens?: number; outputTokenDetails?: { reasoningTokens?: number } } | undefined;
};

export class ModelOutputTruncatedError extends Error {
	/** The cap, thinking setting and usage of the cut-off attempt, for Why? and Ask AI. */
	readonly budget: AiOutputBudget | null;
	constructor(budget: AiOutputBudget | null = null) {
		super("The model ran out of output tokens before finishing");
		this.name = "ModelOutputTruncatedError";
		this.budget = budget;
	}
}

export class TriageOutputError extends Error {
	constructor(reason: string) {
		super(`The model did not return a valid triage object: ${reason}`);
		this.name = "TriageOutputError";
	}
}

/** A compatible provider gets the merged schema as `json_schema` while extensions are active, else `json_object`. */
function responseFormat(jsonMode: boolean, extension: ModelCallExtension | undefined): Record<string, JSONValue> {
	if (!jsonMode) return {};
	if (!extension?.schema) return { response_format: { type: "json_object" } };
	return { response_format: { type: "json_schema", json_schema: { name: "triage", schema: extension.schema } } };
}

type ThinkingChoice = {
	options: Record<string, JSONValue>;
	thinking: AiThinkingSetting;
	effort: string | null;
	room: number;
};

/**
 * Anthropic's thinking for one automatic request. Claude 5 models think by default when `thinking` is left out
 * (Haiku 5.5 at effort high), and thinking counts against `max_tokens`, so a 400-token triage answer was spent
 * thinking and cut off. Without a hint, thinking is switched off where the model allows it; a model that always
 * thinks gets effort low and the thinking room. `minimal` has no Anthropic effort and means as little as allowed.
 */
function anthropicThinking(settings: ModelCallSettings): ThinkingChoice {
	const hint = settings.reasoningEffort;
	const room = settings.thinkingRoomTokens ?? THINKING_ROOM_TOKENS;
	const mode = claudeThinkingDefault(settings.modelId);
	// A chat step sends no thinking setting, as before: the model keeps its own thinking, which helps it choose
	// tools, and the step only gets the room for it.
	if (settings.kind === "chat")
		return mode === "off"
			? { options: {}, thinking: "off", effort: null, room: 0 }
			: { options: {}, thinking: "default", effort: null, room };
	if (settings.plainThinking) return { options: {}, thinking: "default", effort: null, room };
	if (hint && hint !== "minimal") return { options: { effort: hint }, thinking: "on", effort: hint, room };
	if (mode === "always") return { options: { effort: "low" }, thinking: "on", effort: "low", room };
	// Sonnet 5.5 rejects `disabled`; `between_tools` is its lowest setting and, without tools, means no thinking.
	if (mode === "between_tools")
		return { options: { thinking: { type: "between_tools" } }, thinking: "between_tools", effort: null, room: 0 };
	return { options: { thinking: { type: "disabled" } }, thinking: "off", effort: null, room: 0 };
}

function answerTokensOf(settings: ModelCallSettings, extension: ModelCallExtension | undefined): number {
	if (settings.kind === "triage") return TRIAGE_ANSWER_TOKENS + (extension?.outputTokens ?? 0);
	return settings.answerTokens ?? (settings.kind === "chat" ? CHAT_STEP_ANSWER_TOKENS : DRAFT_ANSWER_TOKENS);
}

/** What every request's options carry over from its settings, so a fallback or the retry rebuilds the same request. */
function commonOptions(settings: ModelCallSettings, jsonMode: boolean, extension: ModelCallExtension | undefined) {
	return {
		provider: settings.provider,
		preset: settings.preset,
		kind: settings.kind,
		modelId: settings.modelId,
		...(settings.answerTokens === undefined ? {} : { answerTokens: settings.answerTokens }),
		...(settings.thinkingRoomTokens === undefined ? {} : { thinkingRoomTokens: settings.thinkingRoomTokens }),
		reasoningEffort: settings.reasoningEffort,
		jsonMode,
		...(extension ? { extension } : {}),
		...(settings.retried ? { retried: true } : {}),
		...(settings.plainThinking ? { plainThinking: true } : {}),
	};
}

/**
 * Workers AI's options. Chat is sent as before: no options. Everything else switches thinking off, since Kimi K2.5
 * ignores reasoning_effort and only that keeps it fast and inside the budget.
 */
function workersAiOptions(
	kind: ModelCallKind,
	jsonMode: boolean,
): Pick<ModelCallOptions, "providerOptions" | "thinking"> {
	if (kind === "chat") return { providerOptions: {}, thinking: "default" };
	const json: Record<string, JSONValue> = jsonMode ? { response_format: { type: "json_object" } } : {};
	const options = { chat_template_kwargs: { thinking: false }, ...json };
	// workers-ai-provider 4 reads "workers-ai"; "workersAi" is the camel-cased key newer versions read.
	return { providerOptions: { workersAi: options, "workers-ai": options }, thinking: "off" };
}

function buildOptions(settings: ModelCallSettings, jsonMode: boolean): ModelCallOptions {
	const extension = settings.kind === "triage" ? settings.extension : undefined;
	const answer = answerTokensOf(settings, extension);
	const factor = settings.retried ? CUT_OFF_RETRY_FACTOR : 1;
	const common = commonOptions(settings, jsonMode, extension);
	if (settings.provider === "cloudflare")
		// No thinking room, and a retry widened at most to `WORKERS_AI_RETRY_MAX_TOKENS`: a Workers AI model's output
		// limit might refuse more.
		return {
			...common,
			provider: "cloudflare",
			maxOutputTokens: settings.retried
				? Math.min(answer * factor, Math.max(answer, WORKERS_AI_RETRY_MAX_TOKENS))
				: answer,
			...workersAiOptions(settings.kind, jsonMode),
			reasoningEffort: null,
			effort: null,
			thinkingRoom: 0,
		};
	if (settings.preset === "anthropic") {
		const choice = anthropicThinking(settings);
		return {
			...common,
			maxOutputTokens: (answer + choice.room) * factor,
			providerOptions: { anthropic: choice.options },
			effort: choice.effort,
			thinking: choice.thinking,
			thinkingRoom: choice.room * factor,
		};
	}
	const effort = settings.reasoningEffort;
	// A chat step leaves a reasoning model to think as its provider sets it, so a model known to reason gets the
	// room; any other keeps the 1,200 it always had, which a small endpoint is known to accept.
	const thinks = effort || (settings.kind === "chat" && knownToReason(settings.modelId));
	const room = thinks ? (settings.thinkingRoomTokens ?? THINKING_ROOM_TOKENS) : 0;
	return {
		...common,
		maxOutputTokens: (answer + room) * factor,
		providerOptions: {
			[COMPATIBLE_PROVIDER_NAME]: {
				...responseFormat(jsonMode, extension),
				...(effort ? { reasoningEffort: effort } : {}),
			},
		},
		effort,
		thinking: effort ? "on" : "default",
		thinkingRoom: room * factor,
	};
}

/**
 * The options and output cap of every step of a turn with tools (assistant chat, the assistant by email): 1,200
 * tokens for the step's own answer plus `INTERACTIVE_THINKING_ROOM_TOKENS` for a model that may think. No thinking or
 * effort parameter is sent, as before, so a provider that refuses one cannot end a turn that has no fallback.
 */
export function chatStepOptions(selection: {
	providerKind: AgentProviderKind;
	preset?: AgentProviderPreset;
	modelId?: string | null;
}): ModelCallOptions {
	return buildModelCallOptions({
		provider: selection.providerKind,
		preset: selection.preset,
		kind: "chat",
		modelId: selection.modelId,
		thinkingRoomTokens: INTERACTIVE_THINKING_ROOM_TOKENS,
	});
}

/** Provider-aware options and output budget for one automatic model call (never any tools). */
export function buildModelCallOptions(input: ModelCallInput): ModelCallOptions {
	const reasoningEffort = parseAgentReasoningEffort(input.reasoningEffort) ?? null;
	return buildOptions(
		{
			provider: input.provider,
			preset: input.preset ?? "openai",
			kind: input.kind,
			modelId: input.modelId ?? null,
			answerTokens: input.answerTokens,
			thinkingRoomTokens: input.thinkingRoomTokens,
			reasoningEffort,
			extension: input.extension,
		},
		input.kind === "triage",
	);
}

type TriageModelChoice = {
	triageModelId: string | null;
	mailboxModelId: string | null;
	models: string[];
	rates: Record<string, AgentModelRates>;
};

function knownCost(rates: AgentModelRates | undefined): number | null {
	if (!rates || rates.input === null || rates.output === null) return null;
	return rates.input + rates.output;
}

/**
 * The model automatic reading uses: the mailbox's triage model, else the cheapest configured model
 * with known rates, else the mailbox's chat model, else null for the provider default.
 */
export function chooseTriageModelId(choice: TriageModelChoice): string | null {
	const configured = (id: string | null): id is string => !!id && choice.models.includes(id);
	if (configured(choice.triageModelId)) return choice.triageModelId;
	let cheapest: { id: string; cost: number } | null = null;
	for (const id of choice.models) {
		const cost = knownCost(choice.rates[id]);
		if (cost !== null && (!cheapest || cost < cheapest.cost)) cheapest = { id, cost };
	}
	if (cheapest) return cheapest.id;
	return configured(choice.mailboxModelId) ? choice.mailboxModelId : null;
}

function errorStatus(error: unknown): number | undefined {
	if (!error || typeof error !== "object") return undefined;
	const { statusCode, status } = error as { statusCode?: unknown; status?: unknown };
	if (typeof statusCode === "number") return statusCode;
	return typeof status === "number" ? status : undefined;
}

function errorText(error: unknown): string {
	if (!error || typeof error !== "object") return String(error ?? "");
	const { message, responseBody } = error as { message?: unknown; responseBody?: unknown };
	return `${typeof message === "string" ? message : ""} ${typeof responseBody === "string" ? responseBody : ""}`;
}

/**
 * The options to retry with after a 400 that rejects one of the optional parameters, or null when
 * the error is not such a rejection. Each parameter is dropped at most once.
 */
export function fallbackOptionsAfterError(options: ModelCallOptions, error: unknown): ModelCallOptions | null {
	if (errorStatus(error) !== 400) return null;
	const text = errorText(error);
	if (options.reasoningEffort && /reasoning|effort/i.test(text))
		return buildOptions({ ...options, reasoningEffort: null }, options.jsonMode);
	// An Anthropic-compatible endpoint that refuses `thinking` or `effort` gets neither, with the thinking room.
	if (options.preset === "anthropic" && !options.plainThinking && /thinking|effort/i.test(text))
		return buildOptions({ ...options, plainThinking: true }, options.jsonMode);
	const rejectsFormat = /response_format|json_object|json_schema|json mode/i.test(text);
	// A provider without `json_schema` support first falls back to plain JSON mode, then to none.
	if (options.jsonMode && rejectsFormat && options.extension?.schema && options.provider !== "cloudflare")
		return buildOptions({ ...options, extension: { ...options.extension, schema: null } }, true);
	if (options.jsonMode && rejectsFormat) return buildOptions(options, false);
	return null;
}

/** Runs `call`, retrying without a parameter the provider rejected with a 400. */
export async function callWithFallback<T>(
	options: ModelCallOptions,
	call: (options: ModelCallOptions) => Promise<T>,
): Promise<T> {
	let current = options;
	for (;;) {
		try {
			return await call(current);
		} catch (error) {
			const next = fallbackOptionsAfterError(current, error);
			if (!next) throw error;
			current = next;
		}
	}
}

/** The facts of a cut-off attempt: what Kite sent and what the provider counted. */
export function outputBudgetOf(options: ModelCallOptions, result?: ModelCallResult): AiOutputBudget {
	const used = result?.usage?.outputTokens;
	const thinkingUsed = result?.usage?.outputTokenDetails?.reasoningTokens;
	return {
		cap: options.maxOutputTokens,
		thinkingRoom: options.thinkingRoom,
		extensionRoom: (options.extension?.outputTokens ?? 0) * (options.retried ? CUT_OFF_RETRY_FACTOR : 1),
		thinking: options.thinking,
		effort: options.effort,
		retried: !!options.retried,
		used: typeof used === "number" ? used : null,
		thinkingUsed: typeof thinkingUsed === "number" ? thinkingUsed : null,
	};
}

/**
 * An answer's text, or nothing when a content filter or a refusal ended it: @ai-sdk/openai-compatible gives a
 * refusal as text with finish reason `content-filter`, which must never become a draft or a summary.
 */
export function usableText(result: { text: string; finishReason?: string | null }): string {
	return result.finishReason === "content-filter" ? "" : result.text;
}

/** A `length` finish is a failed attempt: partial JSON is never parsed or repaired. */
export function completedText(result: ModelCallResult, options?: ModelCallOptions): string {
	if (result.finishReason === "length")
		throw new ModelOutputTruncatedError(options ? outputBudgetOf(options, result) : null);
	return usableText(result);
}

/** The same request with `CUT_OFF_RETRY_FACTOR` times the budget, for the one retry after a cut-off answer. */
export function widenedAfterCutOff(options: ModelCallOptions): ModelCallOptions {
	return buildOptions({ ...options, retried: true }, options.jsonMode);
}

/** Whether an answer was cut off and may still be asked once more with a larger budget. */
export function retriesAfterCutOff(finishReason: string | null | undefined, options: ModelCallOptions): boolean {
	// A retry that could not get a larger cap (Workers AI already at its retry limit) would only be cut off again.
	return (
		finishReason === "length" &&
		!options.retried &&
		widenedAfterCutOff(options).maxOutputTokens > options.maxOutputTokens
	);
}

/**
 * One request with its parameter fallbacks, asked once more with `CUT_OFF_RETRY_FACTOR` times the budget when the
 * answer was cut off. Each attempt is its own call, so `call` reserves and settles its own spend (the cut-off one
 * is recorded as `cut_off` with its usage); `onCutOff` runs between the two for a caller that records usage itself.
 * Returns the last result (null when `call` refused) and the options it was sent with; `completedText` then fails a
 * second cut-off with the budget of the retry.
 */
export async function callWithCutOffRetry<T extends { finishReason: string } | null>(
	options: ModelCallOptions,
	call: (options: ModelCallOptions) => Promise<T>,
	onCutOff?: (result: NonNullable<T>, sent: ModelCallOptions) => Promise<void>,
): Promise<{ result: T; sent: ModelCallOptions }> {
	let sent = options;
	const attempt = (start: ModelCallOptions) =>
		callWithFallback(start, (current) => {
			sent = current;
			return call(current);
		});
	const first = await attempt(options);
	if (!first || !retriesAfterCutOff(first.finishReason, sent)) return { result: first, sent };
	await onCutOff?.(first as NonNullable<T>, sent);
	const second = await attempt(widenedAfterCutOff(sent));
	return { result: second, sent };
}

type Generate = (prompt: TriagePrompt, options: ModelCallOptions) => Promise<ModelCallResult>;

/** One request with its parameter fallbacks, and the options that were actually sent. */
async function sentCall(prompt: TriagePrompt, options: ModelCallOptions, generate: Generate) {
	let sent = options;
	const result = await callWithFallback(options, (current) => {
		sent = current;
		return generate(prompt, current);
	});
	return { result, sent };
}

type TriageAttemptInput = {
	prompt: TriagePrompt;
	options: ModelCallOptions;
	/** The module ids of the active extensions, whose `modules` keys the parse keeps. */
	activeModuleIds?: readonly string[];
	/** The request asked for the one-line summary, which the parse then keeps when it is usable. */
	oneLine?: boolean;
	generate: Generate;
	now?: Date;
};

/**
 * One triage attempt: the model call, strict parsing and at most one repair call. A cut-off answer is asked
 * again once with a larger budget (and the repair keeps it); a second cut-off fails the attempt.
 */
export async function runTriageAttempt(input: TriageAttemptInput): Promise<{ result: TriageResult; calls: number }> {
	let options = input.options;
	let calls = 0;
	const run = async (prompt: TriagePrompt): Promise<string> => {
		calls += 1;
		const { result, sent } = await sentCall(prompt, options, input.generate);
		options = sent;
		if (result.finishReason !== "length" || options.retried) return completedText(result, options);
		options = widenedAfterCutOff(options);
		return run(prompt);
	};
	const parse = (text: string) =>
		parseTriageOutput(text, input.now, input.activeModuleIds, input.oneLine ? { oneLine: true } : {});
	const first = await run(input.prompt);
	const parsed = parse(first);
	if (parsed.ok) return { result: parsed.result, calls };
	const repaired = parse(await run(buildTriageRepairPrompt(input.prompt, first, parsed.error)));
	if (repaired.ok) return { result: repaired.result, calls };
	throw new TriageOutputError(repaired.error);
}
