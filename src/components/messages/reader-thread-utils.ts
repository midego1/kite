import type { MessageDetailResponse } from "@/app/(dashboard)/inbox/[messageId]/types";
import type { ThreadMessage } from "@/hooks/types";
import type { ReaderThreadResponse } from "./reader-thread-types";

/**
 * The reader's view of the opened message, built from the thread response the way `GET /api/messages/[id]`
 * answers it, or null when the response does not carry it (an older server, or a conversation too long to list it).
 */
export function detailFromThread(messageId: string, response: ReaderThreadResponse): MessageDetailResponse | null {
	const { opened } = response;
	if (!opened) return null;
	const row = opened.message ?? response.messages?.find((message) => message.id === messageId);
	if (!row) return null;
	const { attachments, ...message } = row;
	return {
		message: {
			...message,
			spoofedContact: opened.spoofedContact ?? null,
			...(opened.sendState ? { sendState: opened.sendState } : {}),
		},
		body: { textBody: row.textBody, htmlBody: row.htmlBody },
		attachments,
		unsubscribeUrl: opened.unsubscribeUrl,
		mailingList: opened.mailingList,
	};
}

/** The conversation the reader lists around the opened message: none when the message is in no conversation. */
export function conversationOf(response: ReaderThreadResponse | null): ThreadMessage[] {
	return response?.threadId ? (response.messages ?? []) : [];
}
