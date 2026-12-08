import { authFetch } from "@/lib/auth/client";
import { assertionToJson, isPasskeyCancel, toRequestOptions } from "@/lib/auth/passkey-client-utils";
import type { PasskeyRequestOptionsJson } from "@/lib/auth/passkeys-types";
import type { StepUpChallenge, StepUpMethod } from "@/lib/auth/step-up-utils";

function errorMessage(data: { error?: unknown }, fallback: string): string {
	return typeof data.error === "string" ? data.error : fallback;
}

async function prove(body: Record<string, unknown>): Promise<void> {
	const res = await authFetch("/api/auth/step-up", {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify(body),
		stepUp: false,
	});
	const data = (await res.json().catch(() => ({}))) as { error?: unknown };
	if (!res.ok) throw new Error(errorMessage(data, "Could not confirm it is you"));
}

export function proveWithPassword(password: string): Promise<void> {
	return prove({ password });
}

export function proveWithCode(code: string): Promise<void> {
	return prove({ code: code.replace(/\s+/g, "") });
}

/** Asks the browser for one of the account's passkeys. Resolves false when the person closed its prompt. */
export async function proveWithPasskey(): Promise<boolean> {
	const optionsRes = await authFetch("/api/auth/step-up/passkey", { method: "POST", stepUp: false });
	const optionsData = (await optionsRes.json().catch(() => ({}))) as {
		ceremonyId?: string;
		options?: PasskeyRequestOptionsJson;
		error?: unknown;
	};
	if (!optionsRes.ok || !optionsData.ceremonyId || !optionsData.options)
		throw new Error(errorMessage(optionsData, "Could not start the passkey check"));
	let credential: Credential | null;
	try {
		credential = await navigator.credentials.get({ publicKey: toRequestOptions(optionsData.options) });
	} catch (error) {
		if (isPasskeyCancel(error)) return false;
		throw new Error("Your browser could not use a passkey.");
	}
	if (!credential) return false;
	await prove({ ceremonyId: optionsData.ceremonyId, credential: assertionToJson(credential as PublicKeyCredential) });
	return true;
}

/** The way the dialog starts with: the password, else the authenticator app, else a passkey. */
export function firstMethod(challenge: StepUpChallenge, passkeysUsable: boolean): StepUpMethod | null {
	return (
		challenge.methods.find((method) => method !== "passkey") ??
		(passkeysUsable && challenge.methods.includes("passkey") ? "passkey" : null)
	);
}
