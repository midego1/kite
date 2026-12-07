import { externalProviderRefused } from "./external-provider";
import { mailboxAiOff } from "./mailbox-ai";
import { MailboxAiOffError } from "./mailbox-ai-utils";
import { getAgentModel, type AgentModelRequest } from "./model";
import { getAgentEnabled, getAgentProviderConfig } from "./provider";
import type { AgentProviderConfig } from "./provider-types";

/** Why a request a person starts (chat, the composer, summaries) may not run; each maps to its own answer. */
export type InteractiveRefusal =
	| "assistant_disabled"
	| "not_configured"
	| "provider_key_unreadable"
	| "external_provider_not_allowed"
	| "mailbox_ai_off";

export class InteractiveModelRefusedError extends Error {
	constructor(readonly reason: InteractiveRefusal) {
		super(reason);
		this.name = "InteractiveModelRefusedError";
	}
}

/** The install-wide reads `interactiveRefusal` decides from, started together instead of one after another. */
export type InteractiveChecks = {
	enabled: Promise<boolean>;
	config: Promise<AgentProviderConfig>;
	/** The external-provider opt-in for that config, read once however often the checks are asked. */
	externalRefused?: Promise<boolean>;
};

/**
 * A read started next to the ones that decide before it. When an earlier one refuses, its outcome is never awaited,
 * so its failure must not be left unhandled; awaiting it still throws, as reading it in turn did.
 */
function quiet<T>(promise: Promise<T>): Promise<T> {
	promise.catch(() => {});
	return promise;
}

/** Starts the reads of `interactiveRefusal` at once, so a caller can run them next to its own. */
export function startInteractiveChecks(env: CloudflareEnv): InteractiveChecks {
	return { enabled: quiet(getAgentEnabled(env)), config: quiet(getAgentProviderConfig(env)) };
}

/** Starts the "No AI for this mailbox" read of `interactiveRefusal`, for a caller that knows the mailbox early. */
export function startMailboxAiCheck(env: CloudflareEnv, mailboxId: string): Promise<boolean> {
	return quiet(mailboxAiOff(env, mailboxId));
}

/**
 * Whether interactive AI may run at all: the assistant is on and, for an external provider, the primary admin has
 * allowed it to read mail (the same switch as automatic reading). Workers AI needs no opt-in. With a mailbox, also
 * whether AI is on for it ("No AI for this mailbox"). The reads run together; the answer is the first refusal in
 * this order, as when they ran one after another, and a read after it that failed does not matter.
 */
export async function interactiveRefusal(
	env: CloudflareEnv,
	mailboxId?: string,
	started: { checks?: InteractiveChecks; mailboxAiOff?: Promise<boolean> } = {},
): Promise<InteractiveRefusal | null> {
	const checks = started.checks ?? startInteractiveChecks(env);
	const aiOff = mailboxId ? (started.mailboxAiOff ?? startMailboxAiCheck(env, mailboxId)) : null;
	if (!(await checks.enabled)) return "assistant_disabled";
	if (aiOff && (await aiOff)) return "mailbox_ai_off";
	const config = await checks.config;
	if (config.keyUnreadable) return "provider_key_unreadable";
	checks.externalRefused ??= externalProviderRefused(env, config.provider);
	if (await checks.externalRefused) return "external_provider_not_allowed";
	return null;
}

/**
 * Whether a further request with a model already chosen (the retry of a cut-off answer) may still run: the same
 * checks as `selectInteractiveModel`, with the opt-in checked for the chosen model's provider.
 */
export async function interactiveRefusalFor(
	env: CloudflareEnv,
	mailboxId: string,
	providerKind: Parameters<typeof externalProviderRefused>[1],
): Promise<InteractiveRefusal | null> {
	const refusal = await interactiveRefusal(env, mailboxId);
	if (refusal) return refusal;
	return (await externalProviderRefused(env, providerKind)) ? "external_provider_not_allowed" : null;
}

/**
 * The model for one chat turn, composer or summary request. The switch, the provider and the opt-in are read again
 * on every request, Try again included, so turning any of them off applies at once.
 */
export async function selectInteractiveModel(env: CloudflareEnv, request: AgentModelRequest) {
	const refusal = await interactiveRefusal(env, request.mailboxId);
	if (refusal) throw new InteractiveModelRefusedError(refusal);
	const selection = await getAgentModel(env, request).catch((error: unknown) => {
		throw error instanceof MailboxAiOffError ? new InteractiveModelRefusedError("mailbox_ai_off") : error;
	});
	if (!selection) throw new InteractiveModelRefusedError("not_configured");
	// The provider can change between the two reads; check the kind of the model actually chosen.
	if (await externalProviderRefused(env, selection.providerKind))
		throw new InteractiveModelRefusedError("external_provider_not_allowed");
	return selection;
}
