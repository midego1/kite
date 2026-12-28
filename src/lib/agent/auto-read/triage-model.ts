import {
	generateText,
	jsonSchema,
	NoObjectGeneratedError,
	Output,
	type LanguageModel,
	type LanguageModelUsage,
} from "ai";
import { claudeHasStructuredOutput } from "../output-budget-utils";
import type { ModelCallOptions, ModelCallResult } from "./model-call-utils";
import type { TriagePrompt } from "./triage-types";
import { buildTriageJsonSchema } from "./triage-utils";

// Longer than any provider takes for a triage answer (and the fake model's 20 s `slow` reply), far
// shorter than the job's 10-minute lease.
export const TRIAGE_CALL_TIMEOUT_MS = 60_000;

const TRIAGE_JSON_SCHEMA = jsonSchema(buildTriageJsonSchema());

export type TriageModelResult = ModelCallResult & { usage: LanguageModelUsage | undefined };

/**
 * workers-ai-provider ignores `response_format` in provider options; it only sends JSON mode for
 * the AI SDK's own structured output. Compatible providers get `json_object` from provider options.
 */
function structuredOutput(options: ModelCallOptions) {
	if (!((options.provider === "cloudflare" || options.preset === "anthropic") && options.jsonMode)) return undefined;
	const schema = options.extension?.schema ? jsonSchema(options.extension.schema) : TRIAGE_JSON_SCHEMA;
	return Output.object({ schema });
}

/** The options' provider options, naming the structured output mode where `claudeHasStructuredOutput` says so. */
function providerOptions(options: ModelCallOptions, structured: boolean): ModelCallOptions["providerOptions"] {
	if (!structured || options.preset !== "anthropic" || !claudeHasStructuredOutput(options.modelId))
		return options.providerOptions;
	const anthropic = { ...options.providerOptions.anthropic, structuredOutputMode: "outputFormat" };
	return { ...options.providerOptions, anthropic };
}

/** One automatic triage request: no tools, no SDK retries (the job retries), provider-aware options. */
export async function generateTriageText(
	model: LanguageModel,
	prompt: TriagePrompt,
	options: ModelCallOptions,
): Promise<TriageModelResult> {
	const output = structuredOutput(options);
	try {
		const result = await generateText({
			model,
			system: prompt.system,
			messages: prompt.messages,
			maxOutputTokens: options.maxOutputTokens,
			providerOptions: providerOptions(options, output !== undefined),
			output,
			maxRetries: 0,
			abortSignal: AbortSignal.timeout(TRIAGE_CALL_TIMEOUT_MS),
		});
		return { text: result.text, finishReason: result.finishReason, usage: result.usage };
	} catch (error) {
		// The SDK's own JSON check rejects fenced or truncated replies; triage parsing decides instead.
		if (NoObjectGeneratedError.isInstance(error))
			return { text: error.text ?? "", finishReason: error.finishReason ?? "other", usage: error.usage };
		throw error;
	}
}
