import { authFetch } from "@/lib/auth/client";

/** One address on the user's bounce and complaint list, as `GET /api/suppressions` answers it. */
export type BouncedAddress = {
	id: string;
	address: string;
	reason: "bounce" | "complaint";
	detail: string | null;
	reportCount: number;
	createdAt: string;
	updatedAt: string;
};

type ListResponse = { suppressions?: BouncedAddress[]; migrationPending?: boolean; error?: unknown };

async function responseData(response: Response): Promise<ListResponse> {
	return response.json<ListResponse>().catch(() => ({}));
}

export async function loadBouncedAddresses(): Promise<{ addresses: BouncedAddress[]; migrationPending: boolean }> {
	const response = await authFetch("/api/suppressions");
	const data = await responseData(response);
	if (!response.ok || !data.suppressions)
		throw new Error(typeof data.error === "string" ? data.error : "Could not load bounced addresses");
	return { addresses: data.suppressions, migrationPending: !!data.migrationPending };
}

export async function removeBouncedAddress(id: string): Promise<void> {
	const response = await authFetch(`/api/suppressions?id=${encodeURIComponent(id)}`, { method: "DELETE" });
	if (!response.ok) {
		const data = await responseData(response);
		throw new Error(typeof data.error === "string" ? data.error : "Could not remove the address");
	}
}

/** Why an address is listed, in words. */
export function bouncedReason(entry: Pick<BouncedAddress, "reason" | "detail">): string {
	if (entry.reason === "complaint") return "Reported your mail as spam";
	return entry.detail ? `Bounced (${entry.detail})` : "Bounced";
}
