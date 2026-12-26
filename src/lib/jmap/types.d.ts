import type { ApiAuthResult } from "@/lib/api/key-auth-types";
import type { AppDatabase } from "@/db";
import type { CapabilityResult, JsonValue, ModuleId } from "@/lib/modules/module-types";

export type JmapId = string;

/** [methodName, arguments, callId] */
export type JmapInvocation = [string, Record<string, unknown>, string];

export type JmapRequest = {
	using: string[];
	methodCalls: JmapInvocation[];
	createdIds?: Record<string, JmapId>;
};

export type JmapResponse = {
	methodResponses: JmapInvocation[];
	createdIds?: Record<string, JmapId>;
	sessionState: string;
};

export type JmapMethodError = { type: string; description?: string; [key: string]: unknown };

/** RFC 8620 §5.3 SetError: why one object in a /set or /import call was rejected. */
export type JmapSetError = {
	type: string;
	properties?: string[];
	description?: string;
	/** `blobNotFound`: the blob ids of an `Email/set` create that are no uploads of the account (RFC 8621 §4.6). */
	notFound?: string[];
};

/** What the enabled modules add to one JMAP request, merged from their `jmap_capability` and `jmap_method` descriptors. */
export type JmapModuleSurface = {
	/** Session capability URN to its capability object. */
	capabilities: Record<string, JsonValue>;
	/** JMAP method name to the capability that answers it. */
	methods: Record<string, { moduleId: ModuleId; name: string }>;
	call(moduleId: ModuleId, name: string, input: JsonValue): Promise<CapabilityResult>;
};

export type JmapContext = {
	env: CloudflareEnv;
	db: AppDatabase;
	auth: ApiAuthResult;
	accountId: string;
	origin: string;
	/** Client-assigned creation ids resolved so far in this request. */
	createdIds: Record<string, JmapId>;
	/** Absent when no module declares anything for this request. */
	modules?: JmapModuleSurface;
	/** The mail state this request's getters answer, read once (`getEmailState`). */
	requestState?: Promise<string>;
	/**
	 * Whether the request names `urn:kite:app` (an app token's session offers it): the Kite properties and filters
	 * answer, held Screener mail can be read, and the change log is read with its held keys. The session and the event
	 * stream of an app token read the log that way too, so their states match the app's requests.
	 */
	kite?: boolean;
	/** The log rows this request's set methods wrote, as `[after, upTo]` seq ranges (`trackWrite`). */
	writes?: Array<[number, number]>;
};

export type JmapMethodHandler = (
	ctx: JmapContext,
	args: Record<string, unknown>,
) => Promise<Record<string, unknown> | JmapMethodError>;

/** How a JMAP Mailbox id maps onto Kite's mailbox × status/folder model. */
export type MailboxRef =
	| { kind: "account"; mailboxId: string }
	| { kind: "role"; mailboxId: string; role: SystemRole }
	| { kind: "folder"; mailboxId: string; folderId: string };

export type SystemRole = "inbox" | "sent" | "drafts" | "archive" | "junk" | "trash";

export type AccessibleMailbox = {
	id: string;
	userId: string;
	localPart: string;
	hostname: string;
	displayName: string | null;
	permission: "read_only" | "send_as" | "send_on_behalf" | "full_access";
	type: "personal" | "shared";
	isPrimary: boolean;
};

export type EmailAddressObject = { name: string | null; email: string };

/** A file an `Email/set` create names: an upload's blob id and what the client says about it. */
export type DraftFile = { blobId?: string; name?: string; type?: string; disposition?: string; cid?: string };

/**
 * The body and files of an `Email/set` create. `structured`: they came from `bodyStructure`, where every file must be
 * an upload; in the flat form a file that is none is left out.
 */
export type DraftContent = { text: string | null; html: string | null; files: DraftFile[]; structured: boolean };

/** The columns a draft row is made of, shared by `Email/set` create and `Email/import`. */
export type DraftRow = {
	mailboxId: string;
	fromAddr: string;
	toAddr: string;
	ccAddr: string | null;
	bccAddr: string | null;
	subject: string | null;
	textBody: string | null;
	htmlBody: string | null;
	inReplyTo: string | null;
	references: string | null;
	read?: boolean;
	starred?: boolean;
	threadId?: string | null;
	providerMessageId?: string | null;
	rawR2Key?: string | null;
	createdAt?: Date;
};

export type EmailBodyPart = {
	partId: string | null;
	blobId: string | null;
	size: number;
	headers?: Array<{ name: string; value: string }>;
	name: string | null;
	type: string;
	charset: string | null;
	disposition: string | null;
	cid: string | null;
	language: string[] | null;
	location: string | null;
	subParts?: EmailBodyPart[];
};

export type FilterCondition = {
	inMailbox?: string;
	inMailboxOtherThan?: string[];
	before?: string;
	after?: string;
	minSize?: number;
	maxSize?: number;
	hasKeyword?: string;
	notKeyword?: string;
	allInThreadHaveKeyword?: string;
	someInThreadHaveKeyword?: string;
	noneInThreadHaveKeyword?: string;
	text?: string;
	from?: string;
	to?: string;
	cc?: string;
	bcc?: string;
	subject?: string;
	body?: string;
	hasAttachment?: boolean;
	/** `[name]` matches messages carrying the header; `[name, value]` those whose value equals it. */
	header?: string[];
	/** `urn:kite:app`: true matches mail held in the Screener, false the rest. */
	"kite:screening"?: boolean;
};

export type FilterOperator = { operator: "AND" | "OR" | "NOT"; conditions: Filter[] };
export type Filter = FilterOperator | FilterCondition;

export type Comparator = { property: string; isAscending?: boolean; collation?: string };
