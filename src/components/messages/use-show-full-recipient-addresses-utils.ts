import { AUTH_SESSION_CHANGED_EVENT, authFetch, getClientSessionKey } from "@/lib/auth/client";

type RecipientAddressSettingsResponse = {
	enabled?: boolean;
	error?: string;
};

async function readEnabled(response: Response, fallback: string): Promise<boolean> {
	const data = (await response.json()) as RecipientAddressSettingsResponse;
	if (!response.ok || typeof data.enabled !== "boolean") {
		throw new Error(typeof data.error === "string" ? data.error : fallback);
	}
	return data.enabled;
}

/**
 * The setting as this tab last got it from the server, for the account that asked. Every opened message draws a new
 * reader, which reads the setting: it asks the server once per account and tab, not once per message. A change made
 * in this tab is kept here too; one made elsewhere shows after a reload.
 */
let stored: { sessionKey: string | null; request: Promise<boolean>; enabled?: boolean } | null = null;

// A request of an account this tab leaves is never answered (authFetch), so nobody may join it later.
if (typeof window !== "undefined") {
	window.addEventListener?.(AUTH_SESSION_CHANGED_EVENT, () => {
		stored = null;
	});
}

/** The setting when this tab already knows it for the signed-in account, so a new reader starts with it. */
export function knownShowFullRecipientAddresses(): boolean | undefined {
	return stored && stored.sessionKey === getClientSessionKey() ? stored.enabled : undefined;
}

export function loadShowFullRecipientAddresses(): Promise<boolean> {
	const sessionKey = getClientSessionKey();
	if (stored && stored.sessionKey === sessionKey) return stored.request;
	const entry: NonNullable<typeof stored> = {
		sessionKey,
		request: authFetch("/api/settings/recipient-addresses").then((response) =>
			readEnabled(response, "Failed to load recipient address settings"),
		),
	};
	stored = entry;
	entry.request.then(
		(enabled) => {
			entry.enabled = enabled;
		},
		() => {
			// A failed request is asked again by the next reader.
			if (stored === entry) stored = null;
		},
	);
	return entry.request;
}

export async function updateShowFullRecipientAddresses(enabled: boolean): Promise<boolean> {
	const sessionKey = getClientSessionKey();
	const response = await authFetch("/api/settings/recipient-addresses", {
		method: "PATCH",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify({ enabled }),
	});
	const saved = await readEnabled(response, "Failed to update recipient address settings");
	stored = { sessionKey, request: Promise.resolve(saved), enabled: saved };
	return saved;
}
