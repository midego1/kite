import type { Message, ThreadMessage, ThreadResponse } from "@/hooks/types";
import type { MailingListInfo } from "@/lib/email/mailing-list-types";

/** What `GET /api/messages/[id]/thread?detail=1` adds for the opened message. */
export type ReaderOpenedDetail = Pick<Message, "spoofedContact" | "sendState"> & {
	/** The opened message's own row, when the conversation leaves it out (a draft or trashed message). */
	message?: ThreadMessage;
	unsubscribeUrl: string | null;
	mailingList: MailingListInfo | null;
};

/** The reader's one request when a message opens: the conversation, and the rest of what it shows of the message. */
export type ReaderThreadResponse = ThreadResponse & { opened?: ReaderOpenedDetail };
