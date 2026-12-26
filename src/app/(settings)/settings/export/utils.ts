import { authFetch } from "@/lib/auth/client";
import {
	TEXT_ONLY_COUNT_HEADER,
	textOnlyExportMessage,
	UNREADABLE_COUNT_HEADER,
} from "@/lib/export/export-message-utils";

/** Downloads the export; answers what the file could not hold in full, or null when it is complete. */
export async function exportMailbox(mailboxId: string, filename: string): Promise<string | null> {
	const params = new URLSearchParams({ mailboxId });
	const response = await authFetch(`/api/export/messages?${params.toString()}`);
	if (!response.ok) {
		const data = (await response.json()) as { error?: string };
		throw new Error(data.error ?? "Export failed");
	}

	const blob = await response.blob();
	const url = URL.createObjectURL(blob);
	const link = document.createElement("a");
	link.href = url;
	link.download = filename;
	document.body.appendChild(link);
	link.click();
	link.remove();
	URL.revokeObjectURL(url);
	return textOnlyExportMessage(
		response.headers.get(TEXT_ONLY_COUNT_HEADER),
		response.headers.get(UNREADABLE_COUNT_HEADER),
	);
}
