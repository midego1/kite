import { sqliteTable, text, integer, index, uniqueIndex, type AnySQLiteColumn } from "drizzle-orm/sqlite-core";
import { sql } from "drizzle-orm";
import { agentSpendCapColumns, mailboxAgentExtraColumns } from "./agent-columns";

export const users = sqliteTable(
	"users",
	{
		id: text("id").primaryKey(),
		email: text("email").notNull().unique(),
		resetEmail: text("reset_email"),
		forwardingEmail: text("forwarding_email"),
		passwordHash: text("password_hash").notNull(),
		name: text("name").notNull(),
		bookingUsername: text("booking_username"),
		timeZone: text("time_zone"),
		avatarKey: text("avatar_key"),
		role: text("role", { enum: ["admin", "user"] })
			.notNull()
			.default("user"),
		// Exactly one account is the primary admin: the one created during setup.
		// They own administrator management and can hand the role to another account.
		isPrimaryAdmin: integer("is_primary_admin", { mode: "boolean" }).notNull().default(false),
		disabled: integer("disabled", { mode: "boolean" }).notNull().default(false),
		canManageMailboxes: integer("can_manage_mailboxes", { mode: "boolean" }).notNull().default(false),
		// Capabilities the primary admin grants to other admins.
		canManageDomains: integer("can_manage_domains", { mode: "boolean" }).notNull().default(false),
		canManageUsers: integer("can_manage_users", { mode: "boolean" }).notNull().default(false),
		keyboardShortcutsEnabled: integer("keyboard_shortcuts_enabled", { mode: "boolean" }).notNull().default(true),
		spamProtectionEnabled: integer("spam_protection_enabled", { mode: "boolean" }).notNull().default(true),
		/** Days a message may stay in Trash or Spam before the scheduled purge deletes it; null keeps it forever. */
		trashRetentionDays: integer("trash_retention_days"),
		// Off shows the mailbox only. On shows Name <mailbox> on To, Cc, and Bcc.
		showFullRecipientAddresses: integer("show_full_recipient_addresses", { mode: "boolean" }).notNull().default(false),
		// Show a review dialog with the rendered message before a composer send.
		sendPreviewEnabled: integer("send_preview_enabled", { mode: "boolean" }).notNull().default(false),
		/** Seconds a composer send is held in the outbound queue so it can be undone; 0 sends at once. */
		undoSendSeconds: integer("undo_send_seconds").notNull().default(0),
		/** Model steps (each tool call is one) the chat assistant may take per question. */
		agentMaxSteps: integer("agent_max_steps").notNull().default(15),
		// TOTP second factor. The secret is written at enrolment and only counts
		// once the user has proven a code from their authenticator.
		totpSecret: text("totp_secret"),
		totpEnabled: integer("totp_enabled", { mode: "boolean" }).notNull().default(false),
		totpConfirmedAt: integer("totp_confirmed_at", { mode: "timestamp" }),
		createdByUserId: text("created_by_user_id").references((): AnySQLiteColumn => users.id, { onDelete: "set null" }),
		createdAt: integer("created_at", { mode: "timestamp" })
			.notNull()
			.$defaultFn(() => new Date()),
	},
	(t) => [uniqueIndex("users_booking_username_idx").on(t.bookingUsername)],
);

export const domains = sqliteTable(
	"domains",
	{
		id: text("id").primaryKey(),
		userId: text("user_id")
			.notNull()
			.references(() => users.id, { onDelete: "cascade" }),
		hostname: text("hostname").notNull(),
		zoneId: text("zone_id").notNull(),
		status: text("status", { enum: ["pending", "active", "error"] })
			.notNull()
			.default("pending"),
		routingStatus: text("routing_status"),
		sendingSubdomainTag: text("sending_subdomain_tag"),
		sendingProvider: text("sending_provider", { enum: ["none", "cloudflare", "resend", "ses"] })
			.notNull()
			.default("none"),
		receivingProvider: text("receiving_provider", { enum: ["none", "cloudflare", "resend", "ses"] })
			.notNull()
			.default("cloudflare"),
		sendingRequested: integer("sending_requested", { mode: "boolean" }).notNull().default(false),
		sendingEnabled: integer("sending_enabled", { mode: "boolean" }).notNull().default(false),
		routingEnabled: integer("routing_enabled", { mode: "boolean" }).notNull().default(false),
		/** Added with DNS setup skipped; set until an admin marks the records done. */
		dnsSkipped: integer("dns_skipped", { mode: "boolean" }).notNull().default(false),
		/** Since when the domain is switched off: it keeps everything and neither sends nor receives. Null while it is on. */
		disabledAt: integer("disabled_at", { mode: "timestamp" }),
		createdAt: integer("created_at", { mode: "timestamp" })
			.notNull()
			.$defaultFn(() => new Date()),
	},
	(t) => [uniqueIndex("domains_hostname_idx").on(t.hostname), index("domains_user_idx").on(t.userId)],
);

export const mailboxes = sqliteTable(
	"mailboxes",
	{
		id: text("id").primaryKey(),
		userId: text("user_id")
			.notNull()
			.references(() => users.id, { onDelete: "cascade" }),
		domainId: text("domain_id")
			.notNull()
			.references(() => domains.id, { onDelete: "cascade" }),
		localPart: text("local_part").notNull(),
		displayName: text("display_name"),
		signature: text("signature"),
		autoReplyEnabled: integer("auto_reply_enabled", { mode: "boolean" }).notNull().default(false),
		autoReplySubject: text("auto_reply_subject").notNull().default("Out of office"),
		autoReplyBody: text("auto_reply_body").notNull().default(""),
		avatarKey: text("avatar_key"),
		type: text("type", { enum: ["personal", "shared"] })
			.notNull()
			.default("personal"),
		useAllDomains: integer("use_all_domains", { mode: "boolean" }).notNull().default(true),
		disabled: integer("disabled", { mode: "boolean" }).notNull().default(false),
		createdAt: integer("created_at", { mode: "timestamp" })
			.notNull()
			.$defaultFn(() => new Date()),
	},
	(t) => [uniqueIndex("mailboxes_address_idx").on(t.domainId, t.localPart), index("mailboxes_user_idx").on(t.userId)],
);

export const mailboxAliases = sqliteTable(
	"mailbox_aliases",
	{
		id: text("id").primaryKey(),
		mailboxId: text("mailbox_id")
			.notNull()
			.references(() => mailboxes.id, { onDelete: "cascade" }),
		domainId: text("domain_id")
			.notNull()
			.references(() => domains.id, { onDelete: "cascade" }),
		localPart: text("local_part").notNull(),
		createdAt: integer("created_at", { mode: "timestamp" })
			.notNull()
			.$defaultFn(() => new Date()),
	},
	(t) => [
		uniqueIndex("mailbox_aliases_address_idx").on(t.domainId, t.localPart),
		index("mailbox_aliases_mailbox_idx").on(t.mailboxId),
	],
);

export const autoReplyDeliveries = sqliteTable(
	"auto_reply_deliveries",
	{
		id: text("id").primaryKey(),
		mailboxId: text("mailbox_id")
			.notNull()
			.references(() => mailboxes.id, { onDelete: "cascade" }),
		recipient: text("recipient").notNull(),
		sentAt: integer("sent_at", { mode: "timestamp" }).notNull(),
	},
	(t) => [
		uniqueIndex("auto_reply_deliveries_mailbox_recipient_idx").on(t.mailboxId, t.recipient),
		index("auto_reply_deliveries_sent_idx").on(t.sentAt),
	],
);

export const mailboxAccess = sqliteTable(
	"mailbox_access",
	{
		id: text("id").primaryKey(),
		mailboxId: text("mailbox_id")
			.notNull()
			.references(() => mailboxes.id, { onDelete: "cascade" }),
		userId: text("user_id")
			.notNull()
			.references(() => users.id, { onDelete: "cascade" }),
		permission: text("permission", { enum: ["read_only", "send_as", "send_on_behalf", "full_access"] })
			.notNull()
			.default("read_only"),
		createdByUserId: text("created_by_user_id").references(() => users.id, { onDelete: "set null" }),
		createdAt: integer("created_at", { mode: "timestamp" })
			.notNull()
			.$defaultFn(() => new Date()),
	},
	(t) => [
		uniqueIndex("mailbox_access_mailbox_user_idx").on(t.mailboxId, t.userId),
		index("mailbox_access_user_idx").on(t.userId),
		index("mailbox_access_mailbox_idx").on(t.mailboxId),
	],
);

export const contacts = sqliteTable(
	"contacts",
	{
		id: text("id").primaryKey(),
		userId: text("user_id")
			.notNull()
			.references(() => users.id, { onDelete: "cascade" }),
		email: text("email").notNull(),
		displayName: text("display_name"),
		avatarKey: text("avatar_key"),
		source: text("source", { enum: ["manual", "inbound", "outbound"] })
			.notNull()
			.default("inbound"),
		blocked: integer("blocked", { mode: "boolean" }).notNull().default(false),
		lastSeenAt: integer("last_seen_at", { mode: "timestamp" }),
		createdAt: integer("created_at", { mode: "timestamp" })
			.notNull()
			.$defaultFn(() => new Date()),
	},
	(t) => [uniqueIndex("contacts_user_email_idx").on(t.userId, t.email), index("contacts_user_idx").on(t.userId)],
);

export const folders = sqliteTable(
	"folders",
	{
		id: text("id").primaryKey(),
		userId: text("user_id")
			.notNull()
			.references(() => users.id, { onDelete: "cascade" }),
		mailboxId: text("mailbox_id")
			.notNull()
			.references(() => mailboxes.id, { onDelete: "cascade" }),
		name: text("name").notNull(),
		color: text("color").notNull().default("#2563eb"),
		/** Whether someone picked the colour (the create dialog, the assistant) rather than taking the default blue. */
		colorIsCustom: integer("color_is_custom", { mode: "boolean" }).notNull().default(false),
		createdAt: integer("created_at", { mode: "timestamp" })
			.notNull()
			.$defaultFn(() => new Date()),
	},
	(t) => [
		uniqueIndex("folders_mailbox_name_idx").on(t.mailboxId, t.name),
		index("folders_user_idx").on(t.userId),
		index("folders_mailbox_idx").on(t.mailboxId),
	],
);

export const jmapMailboxRevisions = sqliteTable("jmap_mailbox_revisions", {
	mailboxId: text("mailbox_id").primaryKey(),
	revision: integer("revision").notNull().default(0),
});

export const apiKeys = sqliteTable("api_keys", {
	id: text("id").primaryKey(),
	// `oauth`: an MCP client connected with OAuth (migration 0106); it has no usable key, only tokens in mcp_oauth_tokens.
	// `calendar_feed`: a calendar subscription link (`src/lib/calendar/feed.ts`); `key_hash` is the token's SHA-256 and
	// only the feed route accepts it. The column has no CHECK constraint, so the new value needed no migration.
	kind: text("kind", { enum: ["legacy", "mcp", "oauth", "calendar_feed"] })
		.notNull()
		.default("legacy"),
	userId: text("user_id")
		.notNull()
		.references(() => users.id, { onDelete: "cascade" }),
	name: text("name").notNull(),
	prefix: text("prefix").notNull(),
	keyHash: text("key_hash").notNull(),
	scopes: text("scopes").notNull(),
	mailboxScopeEnabled: integer("mailbox_scope_enabled", { mode: "boolean" }).notNull().default(false),
	createdAt: integer("created_at", { mode: "timestamp" })
		.notNull()
		.$defaultFn(() => new Date()),
	lastUsedAt: integer("last_used_at", { mode: "timestamp" }),
});

export const messages = sqliteTable(
	"messages",
	{
		id: text("id").primaryKey(),
		userId: text("user_id")
			.notNull()
			.references(() => users.id, { onDelete: "cascade" }),
		mailboxId: text("mailbox_id").references(() => mailboxes.id, { onDelete: "set null" }),
		direction: text("direction", { enum: ["inbound", "outbound"] }).notNull(),
		providerMessageId: text("provider_message_id"),
		folderId: text("folder_id").references(() => folders.id, { onDelete: "set null" }),
		fromAddr: text("from_addr").notNull(),
		toAddr: text("to_addr").notNull(),
		ccAddr: text("cc_addr"),
		bccAddr: text("bcc_addr"),
		subject: text("subject"),
		snippet: text("snippet"),
		textBody: text("text_body"),
		htmlBody: text("html_body"),
		rawR2Key: text("raw_r2_key"),
		status: text("status").notNull().default("received"),
		read: integer("read", { mode: "boolean" }).notNull().default(false),
		starred: integer("starred", { mode: "boolean" }).notNull().default(false),
		snoozedUntil: integer("snoozed_until", { mode: "timestamp" }),
		threadId: text("thread_id"),
		// RFC 5322 threading headers, kept so replies land in the right conversation
		// and so outgoing replies can carry them on to the recipient's client.
		inReplyTo: text("in_reply_to"),
		references: text("references_header"),
		spamScore: integer("spam_score"),
		spamVerdict: text("spam_verdict", { enum: ["inbox", "suspicious", "spam"] }),
		spamSignals: text("spam_signals"),
		spamAnalyzedAt: integer("spam_analyzed_at", { mode: "timestamp" }),
		spamAnalysisError: text("spam_analysis_error"),
		/** When the message last entered Trash or Spam; maintained by triggers (migration 0053). */
		trashedAt: integer("trashed_at", { mode: "timestamp" }),
		createdAt: integer("created_at", { mode: "timestamp" })
			.notNull()
			.$defaultFn(() => new Date()),
	},
	(t) => [
		index("messages_user_created_idx").on(t.userId, t.createdAt),
		index("messages_folder_idx").on(t.folderId),
		index("messages_thread_idx").on(t.mailboxId, t.threadId),
		index("messages_provider_message_idx").on(t.mailboxId, t.providerMessageId),
		index("messages_raw_r2_key_idx").on(t.rawR2Key),
		index("messages_trashed_at_idx").on(t.trashedAt),
		index("messages_inbox_page_idx").on(t.mailboxId, t.status, t.folderId, sql`${t.createdAt} desc`, sql`${t.id} desc`),
		index("messages_thread_key_idx").on(
			t.mailboxId,
			t.status,
			t.folderId,
			sql`coalesce(${t.threadId}, ${t.id})`,
			sql`${t.createdAt} desc`,
			sql`${t.id} desc`,
			t.direction,
			t.snoozedUntil,
		),
		index("messages_mailbox_thread_key_idx").on(t.mailboxId, sql`coalesce(${t.threadId}, ${t.id})`),
		index("messages_counts_idx").on(t.mailboxId, t.status, t.direction, t.folderId, t.read, t.starred, t.snoozedUntil),
		index("messages_starred_idx").on(
			t.mailboxId,
			t.starred,
			sql`coalesce(${t.threadId}, ${t.id})`,
			sql`${t.createdAt} desc`,
			sql`${t.id} desc`,
		),
	],
);

export const spamTokenStats = sqliteTable(
	"spam_token_stats",
	{
		mailboxId: text("mailbox_id")
			.notNull()
			.references(() => mailboxes.id, { onDelete: "cascade" }),
		token: text("token").notNull(),
		spamCount: integer("spam_count").notNull().default(0),
		hamCount: integer("ham_count").notNull().default(0),
		updatedAt: integer("updated_at", { mode: "timestamp" })
			.notNull()
			.$defaultFn(() => new Date()),
	},
	(t) => [
		uniqueIndex("spam_token_stats_mailbox_token_idx").on(t.mailboxId, t.token),
		index("spam_token_stats_mailbox_idx").on(t.mailboxId),
	],
);

export const spamReputation = sqliteTable(
	"spam_reputation",
	{
		mailboxId: text("mailbox_id")
			.notNull()
			.references(() => mailboxes.id, { onDelete: "cascade" }),
		type: text("type", { enum: ["email", "domain", "fingerprint"] }).notNull(),
		key: text("key").notNull(),
		messagesSeen: integer("messages_seen").notNull().default(0),
		spamCount: integer("spam_count").notNull().default(0),
		hamCount: integer("ham_count").notNull().default(0),
		firstSeenAt: integer("first_seen_at", { mode: "timestamp" })
			.notNull()
			.$defaultFn(() => new Date()),
		lastSeenAt: integer("last_seen_at", { mode: "timestamp" })
			.notNull()
			.$defaultFn(() => new Date()),
	},
	(t) => [
		uniqueIndex("spam_reputation_mailbox_type_key_idx").on(t.mailboxId, t.type, t.key),
		index("spam_reputation_mailbox_idx").on(t.mailboxId),
	],
);

export const spamFeedback = sqliteTable(
	"spam_feedback",
	{
		messageId: text("message_id")
			.primaryKey()
			.references(() => messages.id, { onDelete: "cascade" }),
		mailboxId: text("mailbox_id")
			.notNull()
			.references(() => mailboxes.id, { onDelete: "cascade" }),
		actorUserId: text("actor_user_id").references(() => users.id, { onDelete: "set null" }),
		classification: text("classification", { enum: ["spam", "ham", "phishing"] }).notNull(),
		trainingTokens: text("training_tokens").notNull(),
		reputationKeys: text("reputation_keys").notNull(),
		tokenizerVersion: integer("tokenizer_version").notNull().default(1),
		createdAt: integer("created_at", { mode: "timestamp" })
			.notNull()
			.$defaultFn(() => new Date()),
		updatedAt: integer("updated_at", { mode: "timestamp" })
			.notNull()
			.$defaultFn(() => new Date()),
	},
	(t) => [index("spam_feedback_mailbox_idx").on(t.mailboxId)],
);

export const messageAttachments = sqliteTable(
	"message_attachments",
	{
		id: text("id").primaryKey(),
		messageId: text("message_id")
			.notNull()
			.references(() => messages.id, { onDelete: "cascade" }),
		filename: text("filename").notNull(),
		contentType: text("content_type").notNull(),
		size: integer("size").notNull(),
		disposition: text("disposition", { enum: ["attachment", "inline"] })
			.notNull()
			.default("attachment"),
		contentId: text("content_id"),
		/** The object for `storage` 'object' (keys may be shared by several rows); the sentinel `raw:<id>` for 'raw'. */
		r2Key: text("r2_key").notNull(),
		createdAt: integer("created_at", { mode: "timestamp" })
			.notNull()
			.$defaultFn(() => new Date()),
		/**
		 * Migration 0088. 'raw' rows are served from a byte range of the message's raw MIME
		 * (`src/lib/email/attachment-storage.ts`); read these columns only through that module, since a deploy can run
		 * before the migration (`ATTACHMENT_ROW_COLUMNS` leaves them out).
		 */
		storage: text("storage", { enum: ["object", "raw"] })
			.notNull()
			.default("object"),
		rawOffset: integer("raw_offset"),
		rawLength: integer("raw_length"),
		transferEncoding: text("transfer_encoding", { enum: ["base64", "identity"] }),
		sha256: text("sha256"),
		storageCheckedAt: integer("storage_checked_at", { mode: "timestamp" }),
	},
	(t) => [
		index("message_attachments_message_idx").on(t.messageId),
		index("message_attachments_r2_key_idx").on(t.r2Key),
		index("message_attachments_sha256_idx")
			.on(t.sha256, t.size)
			.where(sql`sha256 IS NOT NULL`),
	],
);

export const sharedAttachmentLinks = sqliteTable("shared_attachment_links", {
	id: text("id").primaryKey(),
	attachmentId: text("attachment_id")
		.notNull()
		.references(() => messageAttachments.id, { onDelete: "cascade" })
		.unique(),
	expiresAt: integer("expires_at", { mode: "timestamp" }).notNull(),
	createdAt: integer("created_at", { mode: "timestamp" })
		.notNull()
		.$defaultFn(() => new Date()),
});

export const outboundJobs = sqliteTable("outbound_jobs", {
	id: text("id").primaryKey(),
	userId: text("user_id")
		.notNull()
		.references(() => users.id, { onDelete: "cascade" }),
	messageId: text("message_id").references(() => messages.id, { onDelete: "set null" }),
	status: text("status", { enum: ["queued", "sending", "sent", "failed", "cancelled"] })
		.notNull()
		.default("queued"),
	payload: text("payload").notNull(),
	error: text("error"),
	scheduledAt: integer("scheduled_at", { mode: "timestamp" }),
	createdAt: integer("created_at", { mode: "timestamp" })
		.notNull()
		.$defaultFn(() => new Date()),
	updatedAt: integer("updated_at", { mode: "timestamp" })
		.notNull()
		.$defaultFn(() => new Date()),
});

export const emailTemplates = sqliteTable(
	"email_templates",
	{
		id: text("id").primaryKey(),
		userId: text("user_id")
			.notNull()
			.references(() => users.id, { onDelete: "cascade" }),
		name: text("name").notNull(),
		subject: text("subject").notNull().default(""),
		textBody: text("text_body").notNull().default(""),
		createdAt: integer("created_at", { mode: "timestamp" })
			.notNull()
			.$defaultFn(() => new Date()),
		updatedAt: integer("updated_at", { mode: "timestamp" })
			.notNull()
			.$defaultFn(() => new Date()),
	},
	(t) => [index("email_templates_user_idx").on(t.userId)],
);

export const calendarEvents = sqliteTable(
	"calendar_events",
	{
		id: text("id").primaryKey(),
		userId: text("user_id")
			.notNull()
			.references(() => users.id, { onDelete: "cascade" }),
		mailboxId: text("mailbox_id").references(() => mailboxes.id, { onDelete: "set null" }),
		title: text("title").notNull(),
		description: text("description").notNull().default(""),
		location: text("location").notNull().default(""),
		attendees: text("attendees").notNull().default("[]"),
		color: text("color").notNull().default("blue"),
		repeat: text("repeat", { enum: ["none", "daily", "weekly", "monthly", "weekdays"] })
			.notNull()
			.default("none"),
		repeatDays: text("repeat_days").notNull().default("[]"),
		repeatAnchorDay: integer("repeat_anchor_day"),
		repeatUntil: integer("repeat_until", { mode: "timestamp" }),
		excludedOccurrences: text("excluded_occurrences").notNull().default("[]"),
		timeZone: text("time_zone"),
		startsAt: integer("starts_at", { mode: "timestamp" }).notNull(),
		endsAt: integer("ends_at", { mode: "timestamp" }).notNull(),
		/** UID of the iCalendar invite this event was accepted from; kept exactly as the organizer sent it. */
		icalUid: text("ical_uid"),
		icalSequence: integer("ical_sequence"),
		organizer: text("organizer"),
		sourceMessageId: text("source_message_id").references(() => messages.id, { onDelete: "set null" }),
		status: text("status", { enum: ["confirmed", "tentative"] })
			.notNull()
			.default("confirmed"),
		createdAt: integer("created_at", { mode: "timestamp" })
			.notNull()
			.$defaultFn(() => new Date()),
		updatedAt: integer("updated_at", { mode: "timestamp" })
			.notNull()
			.$defaultFn(() => new Date()),
	},
	(t) => [
		index("calendar_events_user_starts_idx").on(t.userId, t.startsAt),
		index("calendar_events_ical_uid_idx").on(t.userId, t.icalUid),
	],
);

export const bookingEvents = sqliteTable(
	"booking_events",
	{
		id: text("id").primaryKey(),
		userId: text("user_id")
			.notNull()
			.references(() => users.id, { onDelete: "cascade" }),
		name: text("name").notNull(),
		slug: text("slug").notNull().default(""),
		description: text("description").notNull().default(""),
		color: text("color").notNull().default("#2563eb"),
		hostIds: text("host_ids").notNull().default("[]"),
		durationMinutes: integer("duration_minutes").notNull(),
		location: text("location").notNull().default(""),
		weekdays: text("weekdays").notNull().default("[1,2,3,4,5]"),
		startTime: text("start_time").notNull().default("09:00"),
		endTime: text("end_time").notNull().default("17:00"),
		timeRanges: text("time_ranges").notNull().default('[{"startTime":"09:00","endTime":"17:00"}]'),
		timeZone: text("time_zone").notNull().default("UTC"),
		enabled: integer("enabled", { mode: "boolean" }).notNull().default(true),
		createdAt: integer("created_at", { mode: "timestamp" })
			.notNull()
			.$defaultFn(() => new Date()),
		updatedAt: integer("updated_at", { mode: "timestamp" })
			.notNull()
			.$defaultFn(() => new Date()),
	},
	(t) => [
		index("booking_events_user_idx").on(t.userId),
		uniqueIndex("booking_events_user_slug_idx").on(t.userId, t.slug),
	],
);

export const routingRules = sqliteTable(
	"routing_rules",
	{
		id: text("id").primaryKey(),
		userId: text("user_id")
			.notNull()
			.references(() => users.id, { onDelete: "cascade" }),
		domainId: text("domain_id")
			.notNull()
			.references(() => domains.id, { onDelete: "cascade" }),
		// "mailbox" rules run after delivery and file the message into a folder or system status.
		// "domain" rules run during address resolution and can catch-all, forward, or reject.
		scope: text("scope", { enum: ["mailbox", "domain"] })
			.notNull()
			.default("mailbox"),
		name: text("name"),
		enabled: integer("enabled", { mode: "boolean" }).notNull().default(true),
		pattern: text("pattern").notNull(),
		matchField: text("match_field", {
			enum: ["email", "content", "title", "sender", "recipient"],
		})
			.notNull()
			.default("email"),
		matchOperator: text("match_operator", {
			enum: ["contains", "exact", "starts_with", "ends_with", "regex"],
		})
			.notNull()
			.default("contains"),
		matchValue: text("match_value").notNull().default(""),
		mailboxId: text("mailbox_id").references(() => mailboxes.id, { onDelete: "set null" }),
		folderId: text("folder_id").references(() => folders.id, { onDelete: "set null" }),
		action: text("action", { enum: ["store", "forward", "reject", "spam", "trash"] })
			.notNull()
			.default("store"),
		forwardTo: text("forward_to"),
		// Forward actions drop the message by default; keepCopy also delivers it to the mailbox.
		keepCopy: integer("keep_copy", { mode: "boolean" }).notNull().default(false),
		rejectReason: text("reject_reason"),
		priority: integer("priority").notNull().default(0),
		lastMatchedAt: integer("last_matched_at", { mode: "timestamp" }),
		matchCount: integer("match_count").notNull().default(0),
		createdAt: integer("created_at", { mode: "timestamp" })
			.notNull()
			.$defaultFn(() => new Date()),
	},
	(t) => [
		index("routing_rules_domain_scope_idx").on(t.domainId, t.scope, t.enabled),
		index("routing_rules_mailbox_idx").on(t.mailboxId),
		index("routing_rules_priority_idx").on(t.priority),
	],
);

export const webhooks = sqliteTable("webhooks", {
	id: text("id").primaryKey(),
	userId: text("user_id")
		.notNull()
		.references(() => users.id, { onDelete: "cascade" }),
	description: text("description"),
	url: text("url").notNull(),
	secret: text("secret").notNull(),
	events: text("events").notNull(),
	enabled: integer("enabled", { mode: "boolean" }).notNull().default(true),
	maxAttempts: integer("max_attempts").notNull().default(5),
	createdAt: integer("created_at", { mode: "timestamp" })
		.notNull()
		.$defaultFn(() => new Date()),
});

export const webhookDeliveries = sqliteTable(
	"webhook_deliveries",
	{
		id: text("id").primaryKey(),
		webhookId: text("webhook_id")
			.notNull()
			.references(() => webhooks.id, { onDelete: "cascade" }),
		eventType: text("event_type").notNull(),
		payload: text("payload").notNull(),
		// pending | delivered | failed | retrying | exhausted
		status: text("status").notNull().default("pending"),
		attempts: integer("attempts").notNull().default(0),
		responseStatus: integer("response_status"),
		error: text("error"),
		durationMs: integer("duration_ms"),
		lastAttemptAt: integer("last_attempt_at", { mode: "timestamp" }),
		nextRetryAt: integer("next_retry_at", { mode: "timestamp" }),
		createdAt: integer("created_at", { mode: "timestamp" })
			.notNull()
			.$defaultFn(() => new Date()),
	},
	(t) => [
		index("webhook_deliveries_webhook_idx").on(t.webhookId, t.createdAt),
		index("webhook_deliveries_status_idx").on(t.status),
	],
);

export const sessions = sqliteTable("sessions", {
	id: text("id").primaryKey(),
	userId: text("user_id")
		.notNull()
		.references(() => users.id, { onDelete: "cascade" }),
	tokenHash: text("token_hash").notNull().unique(),
	expiresAt: integer("expires_at", { mode: "timestamp" }).notNull(),
	createdAt: integer("created_at", { mode: "timestamp" })
		.notNull()
		.$defaultFn(() => new Date()),
});

/** Single-use links mailed to a user's recovery address. Only the hash is stored. */
export const passwordResetTokens = sqliteTable(
	"password_reset_tokens",
	{
		id: text("id").primaryKey(),
		userId: text("user_id")
			.notNull()
			.references(() => users.id, { onDelete: "cascade" }),
		tokenHash: text("token_hash").notNull().unique(),
		expiresAt: integer("expires_at", { mode: "timestamp" }).notNull(),
		usedAt: integer("used_at", { mode: "timestamp" }),
		createdAt: integer("created_at", { mode: "timestamp" })
			.notNull()
			.$defaultFn(() => new Date()),
	},
	(t) => [index("password_reset_tokens_user_idx").on(t.userId)],
);

/** One-time backup codes for accounts with TOTP, hashed like session tokens. */
export const mfaRecoveryCodes = sqliteTable(
	"mfa_recovery_codes",
	{
		id: text("id").primaryKey(),
		userId: text("user_id")
			.notNull()
			.references(() => users.id, { onDelete: "cascade" }),
		codeHash: text("code_hash").notNull().unique(),
		usedAt: integer("used_at", { mode: "timestamp" }),
		createdAt: integer("created_at", { mode: "timestamp" })
			.notNull()
			.$defaultFn(() => new Date()),
	},
	(t) => [index("mfa_recovery_codes_user_idx").on(t.userId)],
);

/**
 * A password that checked out but still needs a second factor. The challenge
 * token stands in for the password on the follow-up request, so the password
 * is never held client-side between the two steps.
 */
export const loginChallenges = sqliteTable("login_challenges", {
	id: text("id").primaryKey(),
	userId: text("user_id")
		.notNull()
		.references(() => users.id, { onDelete: "cascade" }),
	tokenHash: text("token_hash").notNull().unique(),
	expiresAt: integer("expires_at", { mode: "timestamp" }).notNull(),
	createdAt: integer("created_at", { mode: "timestamp" })
		.notNull()
		.$defaultFn(() => new Date()),
});

export const auditLogs = sqliteTable(
	"audit_logs",
	{
		id: text("id").primaryKey(),
		actorUserId: text("actor_user_id").references(() => users.id, { onDelete: "set null" }),
		targetUserId: text("target_user_id").references(() => users.id, { onDelete: "set null" }),
		mailboxId: text("mailbox_id").references(() => mailboxes.id, { onDelete: "set null" }),
		messageId: text("message_id").references(() => messages.id, { onDelete: "set null" }),
		action: text("action").notNull(),
		metadata: text("metadata"),
		createdAt: integer("created_at", { mode: "timestamp" })
			.notNull()
			.$defaultFn(() => new Date()),
	},
	(t) => [
		index("audit_logs_actor_idx").on(t.actorUserId),
		index("audit_logs_mailbox_idx").on(t.mailboxId),
		index("audit_logs_created_idx").on(t.createdAt),
		index("audit_logs_action_created_idx").on(t.action, t.createdAt),
	],
);

export const appSettings = sqliteTable("app_settings", {
	id: text("id").primaryKey(),
	appName: text("app_name").notNull().default("Mailflare"),
	outboundAttachmentMaxMb: integer("outbound_attachment_max_mb").notNull().default(25),
	resendApiKey: text("resend_api_key"),
	/** JSON: AWS access key, secret and region (see src/lib/aws/config.ts). */
	awsConfig: text("aws_config"),
	/** JSON: the shared SES inbound resources Kite created (bucket, topic, rule set, webhook token). */
	sesReceiving: text("ses_receiving"),
	resendWebhookId: text("resend_webhook_id"),
	resendWebhookSecret: text("resend_webhook_secret"),
	iconKey: text("icon_key"),
	agentEnabled: integer("agent_enabled", { mode: "boolean" }).notNull().default(true),
	agentProvider: text("agent_provider", { enum: ["cloudflare", "compatible"] }),
	agentPreset: text("agent_preset", { enum: ["haimaker", "anthropic", "openai", "openrouter", "groq", "custom"] }),
	agentBaseUrl: text("agent_base_url"),
	agentApiKey: text("agent_api_key"),
	agentModel: text("agent_model"),
	agentModelRates: text("agent_model_rates"),
	/** Install-wide kill switch for automatic reading. */
	agentAutoReadEnabled: integer("agent_auto_read_enabled", { mode: "boolean" }).notNull().default(true),
	agentFullAutoAllowed: integer("agent_full_auto_allowed", { mode: "boolean" }).notNull().default(false),
	...agentSpendCapColumns(),
	/** Automatic reading sends message content to an external OpenAI-compatible provider only when allowed. */
	agentExternalAutoReadAllowed: integer("agent_external_auto_read_allowed", { mode: "boolean" })
		.notNull()
		.default(false),
	/** Operational alert webhook; sealed with APP_ENCRYPTION_KEY because the URL is the credential. */
	alertWebhookUrl: text("alert_webhook_url"),
	/** Payload format override; null means detect it from the URL. */
	alertWebhookKind: text("alert_webhook_kind", { enum: ["slack", "discord", "ntfy", "json"] }),
	/** abuse.ch Auth-Key saved by the owner, sealed with APP_ENCRYPTION_KEY; a URLHAUS_AUTH_KEY or ABUSE_CH_AUTH_KEY secret wins. */
	abuseChAuthKey: text("abuse_ch_auth_key"),
	// Migration 0099 adds seven `semantic_*` columns for search by meaning (enabled, embedding provider, the
	// compatible endpoint's URL and sealed key, the backfill cursor, pause and cap share). Deliberately not mapped
	// here, for the same reason as `attachment_storage_job` below: Drizzle names every mapped column in an INSERT, so
	// every one of the many unrelated settings saves elsewhere that insert a fresh `app_settings` row (resend key,
	// agent settings, general settings, AWS config, SES and Resend receiving, the alert webhook, the abuse.ch key,
	// branding) would fail before the migration ran. `src/lib/semantic/install-settings.ts` reads and writes them
	// with plain SQL.
	// Migration 0090 adds `attachment_storage_job` (JSON: the admin attachment storage job). It is deliberately not
	// mapped here: Drizzle names every mapped column in an INSERT, so every settings save would fail until the
	// migration ran. Only `src/lib/email/attachment-storage-jobs.ts` reads and writes it, with plain SQL.
	updatedAt: integer("updated_at", { mode: "timestamp" })
		.notNull()
		.$defaultFn(() => new Date()),
});

export const mailboxAgentSettings = sqliteTable("mailbox_agent_settings", {
	mailboxId: text("mailbox_id")
		.primaryKey()
		.references(() => mailboxes.id, { onDelete: "cascade" }),
	enabled: integer("enabled", { mode: "boolean" }).notNull().default(false),
	modelId: text("model_id"),
	autoDraftEnabled: integer("auto_draft_enabled", { mode: "boolean" }).notNull().default(false),
	reviewerUserId: text("reviewer_user_id").references(() => users.id, { onDelete: "set null" }),
	...mailboxAgentExtraColumns(),
	dailyLimit: integer("daily_limit").notNull().default(25),
	autonomy: text("autonomy", { enum: ["off", "suggest", "act", "auto"] })
		.notNull()
		.default("off"),
	/** JSON: per-capability switches (calendar, reply, summary, phishing) plus `mutedSenders` and `trustedSenders`. */
	capabilities: text("capabilities").notNull().default('{"calendar":true,"reply":true,"summary":true,"phishing":true}'),
	triageModelId: text("triage_model_id"),
	autoReadDailyLimit: integer("auto_read_daily_limit").notNull().default(200),
	dailySpendCapMicros: integer("daily_spend_cap_micros"),
	pausedUntil: integer("paused_until", { mode: "timestamp" }),
	fullAutoHoldMinutes: integer("full_auto_hold_minutes").notNull().default(10),
	updatedAt: integer("updated_at", { mode: "timestamp" })
		.notNull()
		.$defaultFn(() => new Date()),
});

export const aiUsage = sqliteTable(
	"ai_usage",
	{
		id: text("id").primaryKey(),
		createdAt: integer("created_at", { mode: "timestamp" })
			.notNull()
			.$defaultFn(() => new Date()),
		provider: text("provider").notNull(),
		model: text("model").notNull(),
		source: text("source").notNull(),
		inputTokens: integer("input_tokens"),
		outputTokens: integer("output_tokens"),
		costUsdMicros: integer("cost_usd_micros"),
		mailboxId: text("mailbox_id").references(() => mailboxes.id, { onDelete: "set null" }),
		jobId: text("job_id"),
		/** True while the row holds a spend reservation that has not been reconciled with actual usage. */
		reserved: integer("reserved", { mode: "boolean" }).notNull().default(false),
	},
	(t) => [
		index("ai_usage_created_idx").on(t.createdAt),
		index("ai_usage_mailbox_created_idx").on(t.mailboxId, t.createdAt),
	],
);

export const agentConversations = sqliteTable(
	"agent_conversations",
	{
		id: text("id").primaryKey(),
		userId: text("user_id")
			.notNull()
			.references(() => users.id, { onDelete: "cascade" }),
		mailboxId: text("mailbox_id")
			.notNull()
			.references(() => mailboxes.id, { onDelete: "cascade" }),
		title: text("title").notNull().default("New conversation"),
		createdAt: integer("created_at", { mode: "timestamp" })
			.notNull()
			.$defaultFn(() => new Date()),
		updatedAt: integer("updated_at", { mode: "timestamp" })
			.notNull()
			.$defaultFn(() => new Date()),
	},
	(t) => [index("agent_conversations_owner_idx").on(t.userId, t.mailboxId, t.updatedAt)],
);

export const agentChatMessages = sqliteTable(
	"agent_chat_messages",
	{
		id: text("id").primaryKey(),
		conversationId: text("conversation_id")
			.notNull()
			.references(() => agentConversations.id, { onDelete: "cascade" }),
		role: text("role", { enum: ["user", "assistant", "tool"] }).notNull(),
		content: text("content").notNull(),
		toolName: text("tool_name"),
		createdAt: integer("created_at", { mode: "timestamp" })
			.notNull()
			.$defaultFn(() => new Date()),
	},
	(t) => [index("agent_chat_messages_conversation_idx").on(t.conversationId, t.createdAt)],
);

export const agentJobs = sqliteTable(
	"agent_jobs",
	{
		id: text("id").primaryKey(),
		mailboxId: text("mailbox_id")
			.notNull()
			.references(() => mailboxes.id, { onDelete: "cascade" }),
		sourceMessageId: text("source_message_id")
			.notNull()
			.references(() => messages.id, { onDelete: "cascade" }),
		reviewerUserId: text("reviewer_user_id")
			.notNull()
			.references(() => users.id, { onDelete: "cascade" }),
		status: text("status", { enum: ["pending", "running", "completed", "skipped", "failed"] })
			.notNull()
			.default("pending"),
		attempts: integer("attempts").notNull().default(0),
		nextAttemptAt: integer("next_attempt_at", { mode: "timestamp" })
			.notNull()
			.$defaultFn(() => new Date()),
		leaseUntil: integer("lease_until", { mode: "timestamp" }),
		draftId: text("draft_id").references(() => messages.id, { onDelete: "set null" }),
		reason: text("reason"),
		kind: text("kind", { enum: ["draft", "triage", "line_summary"] })
			.notNull()
			.default("draft"),
		createdAt: integer("created_at", { mode: "timestamp" })
			.notNull()
			.$defaultFn(() => new Date()),
		completedAt: integer("completed_at", { mode: "timestamp" }),
	},
	(t) => [
		uniqueIndex("agent_jobs_source_idx").on(t.mailboxId, t.sourceMessageId, t.kind),
		index("agent_jobs_due_idx").on(t.status, t.nextAttemptAt),
	],
);

export const agentDraftMetadata = sqliteTable("agent_draft_metadata", {
	draftId: text("draft_id")
		.primaryKey()
		.references(() => messages.id, { onDelete: "cascade" }),
	mailboxId: text("mailbox_id")
		.notNull()
		.references(() => mailboxes.id, { onDelete: "cascade" }),
	origin: text("origin", { enum: ["chat", "auto", "mcp", "email"] }).notNull(),
	sourceMessageId: text("source_message_id").references(() => messages.id, { onDelete: "set null" }),
	revision: integer("revision").notNull().default(1),
	humanEditedAt: integer("human_edited_at", { mode: "timestamp" }),
	scheduledAt: integer("scheduled_at", { mode: "timestamp" }),
	createdAt: integer("created_at", { mode: "timestamp" })
		.notNull()
		.$defaultFn(() => new Date()),
});

export const agentSendApprovals = sqliteTable(
	"agent_send_approvals",
	{
		id: text("id").primaryKey(),
		draftId: text("draft_id")
			.notNull()
			.references(() => messages.id, { onDelete: "cascade" }),
		mailboxId: text("mailbox_id")
			.notNull()
			.references(() => mailboxes.id, { onDelete: "cascade" }),
		userId: text("user_id")
			.notNull()
			.references(() => users.id, { onDelete: "cascade" }),
		requestKeyId: text("request_key_id").references(() => apiKeys.id, { onDelete: "set null" }),
		revision: integer("revision").notNull(),
		payloadHash: text("payload_hash").notNull(),
		status: text("status", { enum: ["pending", "claimed", "sent", "unknown", "expired", "cancelled"] })
			.notNull()
			.default("pending"),
		claimedAt: integer("claimed_at", { mode: "timestamp" }),
		messageId: text("message_id"),
		expiresAt: integer("expires_at", { mode: "timestamp" }).notNull(),
		createdAt: integer("created_at", { mode: "timestamp" })
			.notNull()
			.$defaultFn(() => new Date()),
	},
	(t) => [
		index("agent_send_approvals_user_idx").on(t.userId, t.status),
		uniqueIndex("agent_send_approvals_delivery_idx")
			.on(t.draftId)
			.where(sql`status IN ('claimed', 'sent', 'unknown')`),
	],
);

export const mcpKeyMailboxes = sqliteTable(
	"mcp_key_mailboxes",
	{
		keyId: text("key_id")
			.notNull()
			.references(() => apiKeys.id, { onDelete: "cascade" }),
		mailboxId: text("mailbox_id")
			.notNull()
			.references(() => mailboxes.id, { onDelete: "cascade" }),
	},
	(t) => [uniqueIndex("mcp_key_mailbox_idx").on(t.keyId, t.mailboxId)],
);
