import type { SuggestionCount } from "@/lib/agent/auto-read/suggestion-types";
import type { SendState } from "@/lib/messages/send-state-utils";
import type { HtmlBodyMissing } from "@/lib/email/body-types";
import type { MessageVia } from "@/lib/external-accounts/via-utils";

export type MessageStatus = "received" | "sent" | "draft" | "queued" | "failed" | "archived" | "trash" | "spam";

export type MessageFolder =
	"inbox" | "starred" | "snoozed" | "sent" | "drafts" | "archived" | "trash" | "spam" | "screener";

export type MessageDirection = "inbound" | "outbound";

export type Message = {
	id: string;
	userId: string;
	mailboxId: string | null;
	folderId: string | null;
	direction: MessageDirection;
	providerMessageId: string | null;
	fromAddr: string;
	/** Comma-separated recipient list; may include display names. */
	toAddr: string;
	ccAddr?: string | null;
	bccAddr?: string | null;
	fromContactName?: string | null;
	fromContactHasAvatar?: boolean;
	toContactName?: string | null;
	subject: string | null;
	snippet: string | null;
	textBody?: string | null;
	htmlBody?: string | null;
	/** `htmlBody` is null because it could not be read, not because the message has none. */
	htmlBodyMissing?: HtmlBodyMissing;
	status: MessageStatus | string;
	read: boolean;
	starred: boolean;
	snoozedUntil?: string | null;
	threadId: string | null;
	inReplyTo?: string | null;
	references?: string | null;
	spamScore?: number | null;
	spamVerdict?: "inbox" | "suspicious" | "spam" | null;
	spamSignals?: string | null;
	spamAnalyzedAt?: string | null;
	spamAnalysisError?: string | null;
	/**
	 * A trusted contact whose name this message's From header reuses with a different address; only
	 * set on the opened message. The address itself reaches only the mailbox owner or a full-access
	 * viewer; anyone else with access gets `true` (a match exists) with no address.
	 */
	spoofedContact?: string | true | null;
	/** Messages in the same conversation (excluding drafts and trash), when the list API computed it. */
	threadCount?: number;
	/** Unread messages in the conversation; zero means the grouped thread is read. */
	threadUnread?: number;
	/** Inbound messages represented by this grouped row in the current folder. */
	threadInboundCount?: number;
	/** In conversation view: every message this row stands for within the current folder. */
	threadMessageIds?: string[];
	/** Open Kite suggestions per kind over the row's messages; only sent to users with full access. */
	agentSuggestions?: SuggestionCount[];
	/** A queued (scheduled, or held for undo) or failed outbound message: when it goes out, or why it did not. */
	sendState?: SendState;
	/** The message (in conversation view: any message of the row) has a real attachment; a cid-referenced inline image does not count. */
	hasAttachments?: boolean;
	/** The sender waits for a Screener decision: held mail, or a new sender in an Inbox-mode mailbox. */
	screenerPending?: boolean;
	/** The connected account the message came in by (or went out through): the "via" chip. */
	via?: MessageVia;
	/** The one-line AI summary shown instead of the preview, when the mailbox has them on and this mail got one. */
	lineSummary?: string;
	/** Set only on a hybrid search result: which search found this row ("meaning" gets the "Related" mark). */
	match?: "keyword" | "meaning" | "both";
	createdAt: string;
};

export type ThreadMessage = Message & {
	textBody: string | null;
	htmlBody: string | null;
	attachments: Array<{
		contentId: string | null;
		disposition: "attachment" | "inline";
		filename: string;
		id: string;
		messageId: string;
		size: number;
		type: string;
	}>;
};

export type ThreadResponse = {
	threadId: string | null;
	messages?: ThreadMessage[];
	error?: string;
};

export type MessageReadFilter = "all" | "read" | "unread";

export type MessageFilterOptions = {
	query?: string;
	read?: MessageReadFilter;
	title?: string;
	limit?: number;
	offset?: number;
	/** Keyset cursor from the previous page's `nextCursor`; the server then ignores `offset`. */
	cursor?: string | null;
	/** "thread" collapses each conversation to its newest matching message. */
	group?: "thread";
	/** False turns off search by meaning for this request (the By meaning chip off); on by default. */
	semantic?: boolean;
};

export type MessageListResponse = {
	messages?: Message[];
	total?: number;
	limit?: number;
	offset?: number;
	nextCursor?: string | null;
	/** Set only when a query asked for search by meaning: whether it ran, or why it did not. */
	semantic?: "on" | "unavailable";
	semanticReason?: string;
	/** Set only on a hybrid page that left keyword matches out of its cap: "Show all N keyword matches" turns the
	 * By meaning chip off to reach them, through the plain, complete, date-ordered keyword path. */
	keywordTotal?: number;
};

export type FolderCount = {
	total: number;
	unread: number;
};

export type MailboxCount = {
	mailboxId: string;
	/** Every message of the mailbox outside the Screener, in any folder. */
	total: number;
	unread: number;
	/** Inbox total. */
	inbox: number;
	/**
	 * The same numbers as the top-level `folders`, for this mailbox alone, only for the folders asked for with
	 * `?breakdown=` (absent otherwise). Sparse: a folder the mailbox has no mail in is left out, so read it with
	 * `mailboxFolderCount` (`src/lib/mailboxes/mailbox-counts-utils.ts`). Drafts are the user's own.
	 */
	folders?: Partial<Record<MessageFolder, FolderCount>>;
};

export type MessageCounts = {
	folders: Record<MessageFolder, FolderCount>;
	customFolders: Record<string, FolderCount>;
	mailboxes: MailboxCount[];
};

export type MessageCountsDelta = {
	inboxUnreadDelta?: number;
	/** The same change split by mailbox, for the per-mailbox Inbox counts. */
	mailboxInboxUnreadDeltas?: Record<string, number>;
	/** One message's change where the Inbox numbers above do not count it: Starred, a folder, Spam and the like. */
	elsewhere?: MessageUnreadDelta;
};

export type MessageUnreadDelta = {
	mailboxId: string;
	/** The folders that count the message besides the Inbox. */
	folders: MessageFolder[];
	/** The user's own folder it is in. */
	folderId: string | null;
	/** Whether the Inbox numbers of the same delta already move the mailbox's unread. */
	inInbox: boolean;
	unreadDelta: number;
};
