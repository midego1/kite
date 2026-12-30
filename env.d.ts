interface CloudflareEnv {
	DB: D1Database;
	EMAIL: SendEmail;
	BUCKET: R2Bucket;
	INBOUND_QUEUE: Queue<
		| import("./src/lib/email/inbound").InboundQueueMessage
		| import("./src/lib/email/provider-notice-utils").ProviderNotice
	>;
	// The agent queue also carries writing style backfills, background IMAP import jobs, connected-account syncs,
	// connected-account authentication rechecks, Money Watch payment scans and its "Keep receipts" backfill.
	AGENT_QUEUE?: Queue<
		| { kind: "agent.draft"; jobId: string }
		| { kind: "agent.triage"; jobId: string }
		| { kind: "agent.line_summary"; jobId: string }
		| import("./src/lib/agent/writing-style").StyleBackfillMessage
		| import("./src/lib/import/jobs").ImportJobQueueMessage
		| import("./src/lib/external-accounts/sync-utils").ExternalSyncMessage
		| import("./src/lib/external-accounts/sync-utils").ExternalWritebackMessage
		| import("./src/lib/external-accounts/auth-recheck-utils").AuthRecheckMessage
		| import("./src/lib/finance/payment-scan").PaymentScanMessage
		| import("./src/lib/finance/receipt-backfill").BackfillMessage
		| { kind: "agent.assistant_email"; requestId: string }
		// Search by meaning (docs/specs/semantic-search.md): triggers the drain; cheap and idempotent.
		| { kind: "search.embed" }
	>;
	AI?: Ai;
	AI_MODEL?: string;
	AI_BASE_URL?: string;
	AI_API_KEY?: string;
	/**
	 * Vectors for search by meaning off Workers: the Node runtime's `data/vectors.sqlite` brute-force store, or (dev
	 * and e2e, with `SEMANTIC_TEST_STORE`) the in-memory test store. On Workers the `VECTORIZE` binding is used
	 * instead; `src/lib/semantic/vector-store.ts` checks both.
	 */
	VECTORS?: import("./src/lib/semantic/vector-store").VectorStore;
	/** Dev/test only: "1" uses a brute-force test vector store and the fake model's `/embeddings` endpoint as the
	 * compatible embedding provider, instead of `VECTORIZE`/`AI`, which `wrangler dev` cannot emulate locally without
	 * remote access; ignored in production. */
	SEMANTIC_TEST_STORE?: string;
	// The outbound queue also carries webhook retries, manual backup exports, full-backup object copies, storage migration batches, cold storage batches and attachment storage job batches, so that neither needs an extra binding.
	OUTBOUND_QUEUE: Queue<
		| import("./src/lib/email/send").OutboundQueueMessage
		| import("./src/lib/email/webhooks").WebhookRetryMessage
		| import("./src/lib/mailboxes/delete-types").MailboxPurgeMessage
		| import("./src/lib/backups/queue-types").BackupRunMessage
		| import("./src/lib/backups/objects-types").BackupObjectsMessage
		| import("./src/lib/backups/restore-job-types").RestoreJobMessage
		| import("./src/lib/storage/migration-utils").StorageMigrateMessage
		| import("./src/lib/storage/cold-utils").StorageColdMessage
		| import("./src/lib/email/attachment-storage-jobs-types").AttachmentStorageJobMessage
		| import("./src/lib/email/object-deletes-utils").DeleteObjectsMessage
		| import("./src/lib/spam/learn-later-utils").LearnRestMessage
		| import("./src/lib/external-accounts/submit-utils").AppendSentMessage
	>;
	ASSETS: Fetcher;
	IMAGES: ImagesBinding;
	WORKER_SELF_REFERENCE: Fetcher;
	REALTIME: DurableObjectNamespace<import("./src/lib/realtime/hub").RealtimeHub>;
	/** Analytics Engine dataset; absent on older deployments, a no-op on Node. */
	METRICS?: AnalyticsEngineDataset;
	CF_VERSION_METADATA?: WorkerVersionMetadata;
	LOGIN_RATE_LIMIT?: RateLimit;
	AGENT_RATE_LIMIT?: RateLimit;
	BOOKING_RATE_LIMIT?: RateLimit;
	/** Per-user budget on the remote image proxy (`/api/remote-images`); absent on older deployments. */
	REMOTE_IMAGE_RATE_LIMIT?: RateLimit;
	/** Drive public link views and password attempts, keyed by IP; absent on older deployments. */
	DRIVE_LINK_RATE_LIMIT?: RateLimit;
	CF_TOKEN?: string;
	CF_API_KEY?: string;
	CF_EMAIL?: string;
	TURNSTILE_SECRET_KEY?: string;
	/** "node" when served by the self-hosted runtime in server/; unset on Workers. */
	KITE_RUNTIME?: "node";
	/** Shared secret the Cloudflare email relay signs inbound webhooks with (self-hosted only). */
	INBOUND_WEBHOOK_SECRET?: string;
	/** Cloudflare account id, needed for the Email Sending REST API off Workers. */
	CF_ACCOUNT_ID?: string;
	/** Public origin of this install (https://mail.example.com) when it sits behind a proxy. */
	APP_URL?: string;
	/** Database size limit in bytes for the warnings and the import guard; defaults to D1's 10 GB (Workers Free: 500000000). Ignored on Node. */
	D1_MAX_BYTES?: string;
	/** Dev/test only: "1" lets the X-Kite-Test-Database-Size request header stand in for the database size; ignored in production. */
	DATABASE_SIZE_TEST_HEADER?: string;
	/** "off" disables operational alert emails; anything else leaves them on. */
	OPERATIONAL_ALERTS?: string;
	/**
	 * "1" or "true" applies pending database migrations by itself, with the same safety backup the
	 * admin "Apply now" button takes, as soon as the app notices them (see docs/deployment.md).
	 * Off by default; an environment variable because a stored setting could not be read until the
	 * migration it would apply had run.
	 */
	AUTO_APPLY_MIGRATIONS?: string;
	/**
	 * "0", "false", "off" or "no" stops new attachment sharing: a send from a draft, a forward and the assistant then
	 * write their own copy of each file, as releases before it did (docs/specs/attachments-once.md). Rows that already
	 * share an object keep sharing it; deletes always check references. On by default.
	 */
	ATTACHMENT_SHARING?: string;
	/**
	 * "0", "false", "off" or "no" stops raw-backed attachments: received and imported mail then writes a decoded copy of
	 * each attachment, as releases before it did (docs/specs/attachments-once.md). Rows already served from their raw
	 * message keep reading from it. On by default.
	 */
	ATTACHMENT_RAW_INDEX?: string;
	/**
	 * Dev/test only: "1" lets a start of the admin attachment storage job carry `testCrashAfter`, which kills its next
	 * batch part way (scripts/attachment-storage-check.mjs, e2e); ignored in production.
	 */
	ATTACHMENT_STORAGE_TEST_HOOKS?: string;
	/** "0", "false", "off" or "no" forces the opt-in usage statistics off (src/lib/telemetry/); nothing forces them on. */
	KITE_TELEMETRY?: string;
	/** Overrides the collector the daily usage heartbeat is posted to; https only. Empty means nothing is sent. */
	KITE_TELEMETRY_URL?: string;
	/** Dev/test only: "1" or "true" lets the alert webhook use plain http to loopback hosts; ignored in production. */
	ALERT_WEBHOOK_ALLOW_INSECURE?: string;
	/** Dev/test only: "1" lets a custom AI provider be http://127.0.0.1 or http://localhost (the fake model); ignored in production. */
	AI_ALLOW_INSECURE_LOOPBACK?: string;
	/** Dev/test only, with AI_ALLOW_INSECURE_LOOPBACK: a shorter timeout (ms) for Summarize requests, so specs can make one time out; ignored in production. */
	AI_TEST_TIMEOUT_MS?: string;
	/** Dev/test only: "1" lets the remote image proxy fetch http://127.0.0.1 on any port (the e2e image server); ignored in production. */
	REMOTE_IMAGES_ALLOW_LOOPBACK?: string;
	/** Dev/test only: "1" lets the one-click unsubscribe POST go to http(s)://127.0.0.1 on any port (the e2e receiver); ignored in production. */
	UNSUBSCRIBE_ALLOW_LOOPBACK?: string;
	/** Dev/test only: "1" or "true" lets an object store use plain http and loopback hosts (the fake S3, local MinIO); ignored in production. */
	STORAGE_ALLOW_INSECURE_ENDPOINT?: string;
	/** Node server only: "1" or "true" lets an object store be a private or LAN host, such as MinIO beside the server; ignored on Workers. */
	STORAGE_ALLOW_PRIVATE_ENDPOINTS?: string;
	/** Optional read-only S3 store from the environment (Docker bootstrap); see docs/self-hosting.md. Never written to D1. */
	STORAGE_S3_ENDPOINT?: string;
	STORAGE_S3_REGION?: string;
	STORAGE_S3_BUCKET?: string;
	STORAGE_S3_ACCESS_KEY_ID?: string;
	STORAGE_S3_SECRET_ACCESS_KEY?: string;
	/** `virtual` or `path` (default `path`). */
	STORAGE_S3_ADDRESSING?: string;
	/** Comma-separated classes routed to the environment store when no saved route names them: `mail,drive,backups`. */
	STORAGE_S3_CLASSES?: string;
	/** abuse.ch Auth-Key; when set, inbound spam checks look up risky links and attachment hashes on URLhaus and ThreatFox. */
	URLHAUS_AUTH_KEY?: string;
	/** Alias of `URLHAUS_AUTH_KEY`, used only when that is unset. */
	ABUSE_CH_AUTH_KEY?: string;
	/** Dev/test only: an http://127.0.0.1 or http://localhost origin that stands in for both abuse.ch APIs (the e2e fake); ignored in production. */
	ABUSE_CH_TEST_ORIGIN?: string;
	/** Dev/test only: an http://127.0.0.1 or http://localhost origin that stands in for the Cloudflare API's R2 and token calls (the e2e fake); ignored in production. */
	CLOUDFLARE_API_TEST_ORIGIN?: string;
	/** Dev/test only: an http loopback S3 endpoint that stands in for `<account>.r2.cloudflarestorage.com` in the automatic R2 setup; ignored in production. */
	R2_S3_TEST_ENDPOINT?: string;
	/** When set, first-run setup and the first registration must present this token. */
	SETUP_TOKEN?: string;
	/** Any long random string; when set, provider secrets in app_settings are stored encrypted (AES-GCM, key derived with HKDF). */
	APP_ENCRYPTION_KEY?: string;
	/** Most messages one user may send per rolling hour (default 100); "0" removes the limit. */
	SEND_LIMIT_PER_HOUR?: string;
	/** Most messages one user may send per rolling day (default 500); "0" removes the limit. */
	SEND_LIMIT_PER_DAY?: string;
	/** Self-hosted only: resolves a hostname to its addresses so outbound requests can refuse private ones. */
	RESOLVE_HOST?: (hostname: string) => Promise<string[]>;
	/**
	 * Self-hosted only: a name's TXT records through the system resolver, each record's strings joined. Without it
	 * (Workers) TXT lookups go over DNS-over-HTTPS (`src/lib/dns-query.ts`).
	 */
	RESOLVE_TXT?: (name: string) => Promise<string[]>;
	/**
	 * Self-hosted only: opens TCP connections to mail servers (IMAP import) in the shape of `cloudflare:sockets`
	 * `connect()`, resolving the host itself and refusing private addresses (`server/runtime/tcp-connect.ts`).
	 * Unset on Workers, where `src/lib/net/connect.ts` uses `cloudflare:sockets`.
	 */
	TCP_CONNECT?: import("./src/lib/net/types").TcpConnect;
	/**
	 * Self-hosted only: fetch for user-supplied addresses that resolves each host once, refuses private addresses the
	 * caller's policy does not allow and connects to the address it checked (`server/runtime/pinned-fetch.ts`). Unset
	 * on Workers, which cannot reach private networks; `outboundFetch` (`src/lib/security/outbound-fetch.ts`) picks.
	 */
	PINNED_FETCH?: import("./src/lib/security/outbound-fetch").PinnedFetch;
	/**
	 * Self-hosted only: POSTs to a public http(s) URL with the checked addresses pinned for the connection, so DNS
	 * rebinding cannot reach a private host (one-click unsubscribe; `server/runtime/pinned-post.ts`). Unset on Workers,
	 * which cannot reach private networks.
	 */
	PINNED_POST?: import("./src/lib/net/types").PinnedPost;
	/** Dev/test only: "1" or "true" lets mail server connections reach loopback hosts on any port without TLS (the fake IMAP server); ignored in production. */
	EXTERNAL_ACCOUNTS_ALLOW_INSECURE_LOOPBACK?: string;
	/** Node server only: "1" or "true" lets mail server connections reach LAN hosts (RFC 1918, IPv6 ULA; still over TLS, never loopback or link-local); ignored on Workers. */
	EXTERNAL_ACCOUNTS_ALLOW_PRIVATE_HOSTS?: string;
	/** Node server only: comma-separated extra ports mail server connections may use besides 993 and 143 (DavMail, Proton Bridge on 1143); ignored on Workers. */
	EXTERNAL_ACCOUNTS_EXTRA_PORTS?: string;
	/** Microsoft sign-in for connected accounts: the Entra app's Application (client) ID; with the secret, wins over Admin → General. */
	MICROSOFT_OAUTH_CLIENT_ID?: string;
	/** The Entra app's client secret (its Value); set as a secret, never in wrangler.jsonc. */
	MICROSOFT_OAUTH_CLIENT_SECRET?: string;
	/** The Entra tenant: common (default), organizations, consumers, a tenant ID or a tenant domain. */
	MICROSOFT_OAUTH_TENANT?: string;
	/** Google sign-in for connected accounts: the Google Cloud OAuth client's Client ID; with the secret, wins over Admin → General. */
	GOOGLE_OAUTH_CLIENT_ID?: string;
	/** The OAuth client's secret; set as a secret, never in wrangler.jsonc. */
	GOOGLE_OAUTH_CLIENT_SECRET?: string;
	/** Optional: only Google Workspace accounts of this domain may sign in (the ID token's hd). */
	GOOGLE_OAUTH_HOSTED_DOMAIN?: string;
	/** Dev/test only: an http loopback origin that stands in for Microsoft's and Google's sign-in and token endpoints (e2e); ignored in production. */
	EXTERNAL_OAUTH_TEST_ORIGIN?: string;
}
