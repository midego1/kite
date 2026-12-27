import { authFetch } from "@/lib/auth/client";
import type { DriveItemDto } from "@/lib/drive/types";
import { DRIVE_REFRESH_EVENT } from "./drive-utils";

/** The server's `error` text, or the fallback when the answer has none. */
export async function driveError(response: Response, fallback: string): Promise<string> {
	const data = (await response.json().catch(() => null)) as { error?: string } | null;
	return data?.error || fallback;
}

/** A failed Drive API call: the server's message, and its `code` when it sent one. */
export class DriveRequestError extends Error {
	constructor(
		message: string,
		readonly code: string | null,
	) {
		super(message);
	}
}

/** A Drive API call that answers JSON; a failure throws a `DriveRequestError` with the server's message. */
export async function driveRequest<T>(
	url: string,
	init: { method?: string; body?: unknown } = {},
	fallback = "Something went wrong. Please try again.",
): Promise<T> {
	const response = await authFetch(url, {
		method: init.method ?? "GET",
		...(init.body === undefined
			? {}
			: { headers: { "Content-Type": "application/json" }, body: JSON.stringify(init.body) }),
	});
	if (!response.ok) {
		const data = (await response.json().catch(() => null)) as { error?: string; code?: string } | null;
		throw new DriveRequestError(data?.error || fallback, data?.code ?? null);
	}
	return (await response.json()) as T;
}

export function refreshDrive(): void {
	window.dispatchEvent(new Event(DRIVE_REFRESH_EVENT));
}

export function createFolder(name: string, parentId: string | null) {
	return driveRequest<{ item: DriveItemDto }>("/api/drive/folders", { method: "POST", body: { name, parentId } });
}

export function renameItem(id: string, name: string) {
	return driveRequest<{ item: DriveItemDto }>(`/api/drive/items/${encodeURIComponent(id)}`, {
		method: "PATCH",
		body: { name },
	});
}

export type BulkAction = "trash" | "restore" | "delete" | "move";

export function bulkItems(ids: string[], action: BulkAction, parentId?: string | null) {
	return driveRequest<{ count: number }>("/api/drive/items/bulk", {
		method: "POST",
		body: { ids, action, ...(action === "move" ? { parentId: parentId ?? null } : {}) },
	});
}

/**
 * Deletes items forever. When the storage does not delete a file, `confirmLeaving` is asked with the server's words
 * whether to go on and leave it there; null when the answer is no. The files it did delete are gone either way.
 */
export async function deleteItemsForever(
	ids: string[],
	confirmLeaving: (reason: string) => Promise<boolean>,
): Promise<{ count: number } | null> {
	try {
		return await bulkItems(ids, "delete");
	} catch (error) {
		if (!(error instanceof DriveRequestError) || error.code !== "FILES_NOT_DELETED") throw error;
		if (!(await confirmLeaving(error.message))) return null;
		return driveRequest("/api/drive/items/bulk", { method: "POST", body: { ids, action: "delete", leaveFiles: true } });
	}
}

/** `acknowledge`: the user ticked the risk warning of a flagged file, which the server otherwise refuses with 409. */
export function saveAttachment(attachmentId: string, parentId: string | null, acknowledge = false) {
	return driveRequest<{ item: DriveItemDto }>(
		`/api/drive/attachments/${encodeURIComponent(attachmentId)}/save`,
		{ method: "POST", body: acknowledge ? { parentId, acknowledge } : { parentId } },
		"Could not save to Drive",
	);
}
