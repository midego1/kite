# Operations and review ownership

Repository review owner: `@midego1` (see `.github/CODEOWNERS`). Production
operators must be identified by the deployment owner; no on-call rota, paging
integration, dashboard or alert destination is configured by these changes.

## Verification surfaces

- PR validation: application/relay checks, build and local relay integration
  behind the "Mission validation" check, the Chromium suite behind "E2E", and
  `npm run build:node` in the parallel "Node build" job of
  `.github/workflows/ci.yml`. Verify the exact job
  name before making it a required check.
- Advisory: `.github/workflows/pr-report.yml` summarizes security, quality,
  coverage and repository rules on each pull request. It is not a required check.
- Documentation: `.github/workflows/docs.yml` validates generated route inventory
  and documented command/link contracts.
- Security: `.github/workflows/security.yml` runs redacted Gitleaks history checks
  and repository-owned Semgrep source rules. Scheduled runs require the workflow
  on the default branch and GitHub Actions to be enabled.
- Runtime: structured logs are available at their deployment's existing log
  destination. Worker/Node request wrappers emit JSON status/duration events
  for server errors, client errors and slow requests (over 1000 ms), not for
  fast successful ones, and propagate W3C `traceparent`; relay receive logs include correlation and
  duration metadata, and relay callbacks pass `traceparent` to the app. There
  is no external trace collector configured. Workers Builds status belongs to the existing Cloudflare Git
  integration. No new remote data collection is installed here.

`GET /api/setup/status` is the existing availability probe. A 200 indicates the
setup/database reads completed; inspect the JSON for setup state. It includes
domain metadata, so do not attach the response publicly. It does not verify
email delivery, queues, R2, providers or backup freshness.
The relay exposes `GET /health` as a liveness check only; it does not contact
the upstream app or validate provider credentials. Relay callbacks time out
after 15 seconds. Use synthetic delivery
and a verified backup record for those checks.

## Metrics

The Worker and the relay write data points to the Workers Analytics Engine dataset `kite_metrics` (binding `METRICS`; the dataset is created on the first write). The Node runtime uses a no-op. Labels hold categories only: route templates, HTTP method, status class, queue name, message kind, provider and outcome. Addresses, ids, URLs, paths and error text are never recorded. Any label that is not a short `[A-Za-z0-9_.:/[]{}-]` string without `@` is stored as `other`.

Fixed layout (`src/lib/metrics.mjs`):

- `index1`: event (`http`, `queue`, `send`, `webhook`, `relay`, `inbound`).
- `blob1..blob7`: event, service (`kite`, `kite-email-relay`, `node`), name, outcome, status class, detail, version (the Worker version id, from `CF_VERSION_METADATA`).
- `double1..double4`: duration in ms, status, attempts, and `1`.

Route templates come from `src/lib/metrics-routes.generated.json`, written by `node scripts/docs-generate.mjs` and checked by `npm run docs:check`.

Example, 5xx rate and p95 per route over the last hour, run against `https://api.cloudflare.com/client/v4/accounts/$ACCOUNT_ID/analytics_engine/sql` with a token that has Account Analytics Read:

```sql
SELECT blob3 AS route, SUM(_sample_interval) AS requests,
  SUM(IF(blob5 = '5xx', _sample_interval, 0)) AS errors,
  quantileWeighted(0.95, double1, _sample_interval) AS p95_ms
FROM kite_metrics WHERE index1 = 'http' AND timestamp > NOW() - INTERVAL '1' HOUR
GROUP BY route ORDER BY requests DESC LIMIT 25
```

## After a deploy

A push to `main` deploys the main Worker through the Cloudflare Git integration. The email relay is deployed separately by hand. Work through the section for each Worker you changed, then compare before and after.

### Main Worker (kite)

1. In GitHub, open the commit's checks and confirm `Workers Builds: kite` (app `cloudflare-workers-and-pages`) passed. `.github/workflows/deploy-record.yml` then records a GitHub deployment; the repository's **Deployments → production** entry carries the commit and the Worker version. `.github/workflows/release-publish.yml` tags the commit `v<VERSION>` and publishes its GitHub release; a log line starting `VERSION is still` on that run means the merge did not bump `VERSION` ([Releasing](releasing.md#after-the-merge)). If the release commit deployed but its `Release publish` run did not run, was cancelled or failed, run that workflow by hand with the commit SHA before anything else is merged: otherwise the next merge gets the tag, and that is final ([Releasing](releasing.md#when-a-release-is-merged-but-not-published)).
2. In the Cloudflare dashboard open Workers & Pages → `kite` → Deployments and note the new version id. Keep the previous id for the comparison below.
3. Open Logs (Observability) and search for these JSON events:
   - `http.request_completed`: 5xx responses, 4xx responses and slow requests (over 1000 ms).
   - `http.request_failed`: an exception escaped a route.
   - `queue.processing_failed`: a queue message failed and will be retried.
   - `inbound.enqueue_failed`: the email handler could not store or enqueue inbound mail (a Mail store or queue failure). The handler deletes the raw object it wrote and throws instead of bouncing the message, so the sender's server retries; see [Temporary failures and retries](#temporary-failures-and-retries).
   - `inbound.copy_forward_failed`: the message was stored and queued, but forwarding a kept copy (a forward rule with a copy, account forwarding) failed. The message is not retried.
   - `backup.scheduled_failed`: the scheduled backup failed.
   - `backup.stale_marked_failed`: a queued or running backup was interrupted and was marked failed.
   - `backup.objects_not_started`: a full backup finished, but the copy of its mail files never started; its row shows it as incomplete, with **Retry copying**.
   - `alerts.*`: the operational alert run (see [Operational alerts](#operational-alerts)).
4. Open Metrics and compare requests, errors and CPU time with the period before the deploy.
5. On the Admin overview, the database card (`src/components/admin-update-card.tsx`, `GET /api/admin/migrations`) shows pending D1 migrations. Apply them from there; deploys never migrate for you. Until they are applied, the mailbox shows a compact **Database update** card with an **Update now** button (`GET /api/migrations/pending`), and inbound mail is retried rather than stored. With `AUTO_APPLY_MIGRATIONS=1` the first check or queue batch applies them instead, after saving the usual safety backup.
6. `GET /api/setup/status` answers 200 when the setup and database reads work. It does not prove queues, R2 or providers.
7. Send a synthetic message from a mailbox and receive one from outside. Both must arrive. Use only `example.com` style synthetic addresses.

### Email relay (kite-email-relay)

The relay is deployed manually by the self-hosting operator. It has no Workers Builds check.

1. Dashboard → Workers & Pages → `kite-email-relay` → Deployments, and note the version id.
2. In Observability look for `relay.request_failed` (the app was unreachable, timed out, answered an error other than 413, or sent an unreadable decision) and `relay.forward_failed` (a forward decision could not be carried out). `relay.request_completed` is the success event. In both cases the relay throws rather than bouncing, so the sender's server retries; a `relay.forward_failed` with a stored copy is only logged. See [Temporary failures and retries](#temporary-failures-and-retries).
3. `GET /health` on the relay is a liveness check only. It does not contact the app.
4. Analytics Engine rows for the relay have `blob2 = 'kite-email-relay'`. The outcomes are `reject`, `store`, `forward`, `forward_failed`, `too_large`, `upstream_too_large` and `upstream_error`. Only `too_large`, `upstream_too_large` and `reject` bounce the message; `upstream_error` (and `forward_failed` for a forward rule without a copy) is a temporary failure the sender retries. Watch `upstream_error`: the relay's configuration errors land there too. A stream of `relay.request_failed` with status 401 means `INBOUND_WEBHOOK_SECRET` differs between the relay and the server, and 503 means the server has none. Nothing bounces then: senders keep retrying for up to four or five days and mail arrives once the secrets agree, so these show up only as silent delays.
5. The relay has no email alerts. Watch its logs and metrics yourself.

### Analytics Engine queries

Query the dataset `kite_metrics` through the SQL API. The layout is in [Metrics](#metrics): `index1` is the event, `blob1..blob7` are event, service, name, outcome, status class, detail and version, and `double1..double4` are duration in ms, status, attempts and `1`.

```sh
curl "https://api.cloudflare.com/client/v4/accounts/$ACCOUNT_ID/analytics_engine/sql" \
  -H "Authorization: Bearer $TOKEN" \
  --data "SELECT blob7 AS version, SUM(_sample_interval) AS requests FROM kite_metrics WHERE index1 = 'http' AND timestamp > NOW() - INTERVAL '1' HOUR GROUP BY version"
```

The token needs Account → Account Analytics → Read. Never paste the token into issues, pull requests or chat.

Useful queries (replace the `--data` text):

```sql
-- Queue retries and acks by queue and message kind
SELECT blob6 AS queue, blob3 AS kind, blob4 AS outcome, SUM(_sample_interval) AS messages
FROM kite_metrics WHERE index1 = 'queue' AND timestamp > NOW() - INTERVAL '1' HOUR
GROUP BY queue, kind, outcome ORDER BY messages DESC

-- Send failures by provider
SELECT blob3 AS provider, blob4 AS outcome, SUM(_sample_interval) AS sends
FROM kite_metrics WHERE index1 = 'send' AND timestamp > NOW() - INTERVAL '1' HOUR
GROUP BY provider, outcome

-- Webhook deliveries by outcome (delivered, retrying, exhausted)
SELECT blob4 AS outcome, SUM(_sample_interval) AS deliveries
FROM kite_metrics WHERE index1 = 'webhook' AND timestamp > NOW() - INTERVAL '1' HOUR
GROUP BY outcome

-- Relay decisions and failures
SELECT blob4 AS outcome, SUM(_sample_interval) AS messages
FROM kite_metrics WHERE index1 = 'relay' AND blob2 = 'kite-email-relay' AND timestamp > NOW() - INTERVAL '1' HOUR
GROUP BY outcome
```

### Compare before and after

1. Note the old and the new version ids.
2. Query equal windows, for example 30 minutes before and 30 minutes after the deploy, grouped by `blob7` (the version). `blob7` is empty when `CF_VERSION_METADATA` is not bound; then group by time window instead.
3. Compare the 5xx rate, p95 duration per route, the queue retry rate, send failures by provider, exhausted webhook deliveries and relay `upstream_error` counts.
4. Consider a rollback when the 5xx rate is more than twice the old rate and above 1%, or when sends or relay forwarding fail persistently. Follow [backup and deployment recovery](runbooks/recovery.md). The operator performs any rollback.

### Operational alerts

A cron trigger (`*/5 * * * *`) runs the alert check in the Worker; Node/Docker runs it on the same 5-minute schedule (`server/runtime/scheduler.ts`). The code lives in `src/lib/alerts/`. The rules:

| Rule                | Fires when                                                          |
| ------------------- | ------------------------------------------------------------------- |
| Failed sends        | 5 or more outbound jobs failed in the last 60 minutes               |
| Stuck outbound jobs | any job has been queued for over 30 minutes or sending for over 15 |
| Received mail Kite gave up on | any received message could not be delivered after six days of trying, could not be queued again, or could not be forwarded by a rule that keeps no copy ([below](#when-the-file-storage-cannot-be-reached)) |
| Exhausted webhooks  | any webhook delivery ran out of retries in the last 60 minutes      |
| Failed backups      | any backup failed in the last 60 minutes                            |
| Incomplete backups  | a full backup finished in the last 60 minutes without all of its mail files, or its copy stopped (files that are really gone do not count; see [Full backups](#full-backups)) |
| Email relay header signature | the email relay sent a request without a header signature, or with a wrong one, in the last 60 minutes: its mail arrives, but sender authentication counts as unknown until the relay is updated (or `INBOUND_WEBHOOK_SECRET` matches) |
| Database nearly full | the database is above 90% of its size limit (see [Database size](#database-size)); never fires on Node, where there is no limit |
| Email relay older signature (low priority) | the email relay still signs with the older header signature form, accepted until the first release on or after 2027-01-31 ([#118](https://github.com/midego1/kite/issues/118)); update the relay |

Behaviour:

- The first run records a baseline in `system/alert-state.json` (an object in the R2 bucket) and sends nothing. Rules that count events (failed sends, exhausted webhooks, failed and incomplete backups) look back 60 minutes but never earlier than the baseline, so older events never alert. Stuck outbound jobs are not filtered by the baseline: a job that was already stuck at the first run is still stuck on the second run, and alerts then (subject to the hourly email limit).
- At most one notification is sent per hour, and one notification combines all new alerts.
- An unchanged problem is repeated after 24 hours. A problem that clears and returns alerts again.
- Set `OPERATIONAL_ALERTS=off` to turn the check off. This also stops the webhook and hides the banner.

#### Channels

| Channel        | Destination                                                                    | Configured in                         |
| -------------- | ------------------------------------------------------------------------------ | ------------------------------------- |
| Email          | The primary admin's recovery address (`reset_email`), or else its login email | Settings → Account (recovery email)   |
| Webhook        | One URL: Slack, Discord, ntfy or any endpoint that accepts JSON                | Admin → Alerts (primary admin only)   |
| Admin banner   | Every admin's dashboard, while a rule is active                                | Always on; nothing to configure       |

The webhook is optional. It is one setting for the whole deployment, stored in `app_settings` (migration `drizzle/migrations/0059_add_alert_webhook.sql`). The URL is encrypted with `APP_ENCRYPTION_KEY` when that key is set, like other provider secrets. Admin → Alerts never shows the saved URL again, only its host (for example `Saved: hooks.slack.com/…`), because the URL is the credential.

#### Set up a webhook

Open Admin → Alerts as the primary admin, paste the URL, leave **Format** on **Auto-detect** or pick one, and press **Save**. Auto-detect picks Slack for `hooks.slack.com`, Discord for `discord.com` or `discordapp.com` (including `ptb.` and `canary.`) with a path starting `/api/webhooks/`, ntfy for `ntfy.sh`, and Generic JSON for anything else. A Format other than Auto-detect always wins. **Remove** deletes the URL and the format.

The URL must use `https`, must not contain a user name or password, and must not point at a private, loopback, link-local or internal address (on Node the host name is also resolved and checked). Saving rejects such a URL, and every send checks it again.

- **Slack:** create an app with Incoming Webhooks (or use an existing one), add a webhook to the channel, and copy its URL, for example `https://hooks.slack.com/services/EXAMPLE/EXAMPLE/EXAMPLE`.
- **Discord:** Server settings → Integrations → Webhooks → New Webhook, choose the channel, then Copy Webhook URL, for example `https://discord.com/api/webhooks/000000/EXAMPLE`.
- **ntfy.sh:** pick a hard-to-guess topic name and use `https://ntfy.sh/<topic>`, for example `https://ntfy.sh/example-topic`. Subscribe to the same topic in the ntfy app. Anyone who knows a public topic name can read it.
- **Self-hosted ntfy:** use `https://<your-ntfy-host>/<topic>` and set Format to **ntfy**, since auto-detect only recognises `ntfy.sh` and would otherwise send Generic JSON. Kite sends no `Authorization` header, so allow anonymous publishing to that topic (or put an access token in the URL in a form your ntfy server accepts).
- **Generic JSON:** any HTTPS endpoint that accepts a `POST` with a JSON body, for example `https://alerts.example.com/hook`. Use this for your own automation or a paging service's generic webhook.

#### Payloads

Every request is a `POST` with `redirect: manual`. A 2xx answer is a success; anything else, including a redirect, is a failure. The response body is never read. With `APP_URL` set, each alert line is followed by a link to the page to check; without it, the links are left out and `url` is `null`.

Slack (`content-type: application/json`):

```json
{
	"text": "Kite: 2 operational alerts\n\n- Failed backups: 1\n  https://mail.example.com/backups\n- Outbound messages stuck in the queue: 2\n  https://mail.example.com/admin"
}
```

Discord (`content-type: application/json`; `content` is cut to 2000 characters):

```json
{
	"content": "Kite: 2 operational alerts\n\n- Failed backups: 1\n  https://mail.example.com/backups\n- Outbound messages stuck in the queue: 2\n  https://mail.example.com/admin"
}
```

ntfy (plain text; the subject goes in the `Title` header):

```http
Content-Type: text/plain; charset=utf-8
Title: Kite: 2 operational alerts
Priority: high
Tags: warning

- Failed backups: 1
  https://mail.example.com/backups
- Outbound messages stuck in the queue: 2
  https://mail.example.com/admin
```

Generic JSON (`content-type: application/json`):

```json
{
	"app": "Kite",
	"alerts": [
		{ "rule": "backup_failed", "name": "Failed backups", "count": 1 },
		{ "rule": "outbound_stuck", "name": "Outbound messages stuck in the queue", "count": 2 }
	],
	"url": "https://mail.example.com",
	"sentAt": "2026-10-08T09:15:00.000Z"
}
```

The `rule` values are `backup_failed`, `backup_incomplete`, `outbound_failed`, `outbound_stuck`, `inbound_given_up`, `webhook_exhausted`, `relay_signature` and `relay_signature_legacy`. Only a test send adds `"test": true`.

#### Send test alert

**Send test alert** on Admin → Alerts (`POST /api/admin/alerts/webhook/test`) posts one test message to the saved URL in its effective format, once, with a 10-second timeout and no retry. It never sends email and does not touch the alert state. The page reports success, or the reason (timeout, network error, HTTP status, blocked URL, unreadable setting) and the HTTP status when there is one. The test message is one alert named `Test alert` with the subject `Kite: test alert`; ntfy gets `Priority: default` and `Tags: white_check_mark`, and Generic JSON looks like this:

```json
{
	"app": "Kite",
	"alerts": [{ "rule": "test", "name": "Test alert", "count": 1 }],
	"url": null,
	"sentAt": "2026-10-08T03:21:14.108Z",
	"test": true
}
```

#### Delivery

- Email and webhook are tried independently and at the same time; a failure in one never stops the other.
- Each channel gets a timeout per attempt (15 seconds for email, 10 seconds for the webhook) and one retry about a second later. A blocked or unreadable webhook URL is not retried.
- An alert counts as delivered when at least one channel succeeds. So when email fails (for example no domain can send, or the provider is down) but the webhook works, the alert still arrives by webhook, and the hourly limit and 24-hour reminder apply as usual. The log shows `alerts.channel_failed` for the email and `alerts.notified` with `channels: ["webhook"]`.
- When every channel that was tried fails, nothing is marked as sent and the next attempt waits one hour (`alerts.notify_failed`).
- When no channel is available (no sending domain and no webhook), the run logs `alerts.notify_skipped` and tries again on the next run.
- The throttle and reminder rules are the same as before the webhook existed; they count a notification on any channel.
- If `APP_ENCRYPTION_KEY` changes and the saved URL can no longer be decrypted, Admin → Alerts still shows a webhook as configured, the webhook channel fails with `alerts.webhook_unreadable`, and you need to save the URL again.

#### Privacy

Emails and webhook payloads contain only the app name, rule ids, rule names, counts, links to Kite pages and the send time. They never contain addresses, message or job ids, fingerprints or error text. Logs record the channel, attempt, reason and HTTP status, never the webhook URL or host, the recipient or the receiver's response.

#### ALERT_WEBHOOK_ALLOW_INSECURE (dev and test only)

`ALERT_WEBHOOK_ALLOW_INSECURE=1` (or `true`) lets the webhook use `http` to a loopback address (`localhost`, `127.0.0.0/8`, `[::1]`) so a local receiver can be used in development and the Playwright suite. It allows nothing else: other private addresses stay blocked and other hosts still need `https`. It is refused in production: the check ignores the flag whenever `NODE_ENV` is `production`, which is always the case in a built Worker and in the Docker image, and `vite.config.ts` passes it to the Worker only for `vite dev`, so it never reaches a build. Never set it on a deployment.

#### Admin banner

While any rule is active, every admin sees a compact notice in the sidebar, above Settings (over the page on phones and while the sidebar is collapsed), listing each alert with its count and a link to the page to check. It reads `GET /api/admin/alerts/active`, which only evaluates the rules: it sends nothing and writes no state. The banner loads when the page opens and refreshes every 5 minutes; users who are not admins never request it. **Dismiss** hides it in that browser until the set of active alerts changes (a new rule fires, or a rule clears and returns); a count changing alone does not bring it back. Dismissal is stored in the browser under `kite-dismissed-alerts`.

#### Blind spots

Email alerts need working outbound sending, and webhook alerts need the receiver to be reachable. Configure the webhook so a sending outage still reaches you. If both fail, check the logs for `alerts.notify_failed` and `alerts.channel_failed`.

### Database size

D1 holds the whole mailbox, and a database has a hard size limit: 10 GB on Workers Paid, 500 MB on Workers Free. Kite reads the current size from the `size_after` field that every D1 result carries (`getDatabaseSize` in `src/lib/db/size.ts`; on Node the SQLite wrapper fills the same field from `page_count * page_size`, and there is no limit).

- **Limit.** The default is 10 GB. On Workers Free set the variable `D1_MAX_BYTES=500000000` so the warnings use the right limit. Values are decimal bytes, as Cloudflare states the limits.
- **Admin → Overview** shows the size against the limit for the primary admin: amber from 70%, red from 90%. The operational alert "Database nearly full" fires at 90% (see [Operational alerts](#operational-alerts)).
- **Imports.** Settings → Import estimates what a limited import adds (messages × the install's average D1 bytes per message, 40 KB until it holds 1,000 messages, at most 128 KB per message) and warns from 70% of the limit. Above 90%, now or after the import, **Start** needs **Import anyway**, and the server refuses the request with 409 `DATABASE_NEARLY_FULL` without `confirmDatabaseFull`. Whole-folder imports do not know their size before they start, so only the current size counts. Whole-account imports add up the per-folder message counts and sizes the plan reported or the page measured (see [Sizes before you start](modules.md#sizes-before-you-start)); the browser sends those back, so they are advisory, and a single unknown count leaves only the current size to check. The estimate stores attachments inside the raw message, so mail storage grows by at least the raw size (1.51 times with `ATTACHMENT_RAW_INDEX=off`); attachments the MIME index cannot verify and offloaded HTML bodies add more, and the database share is capped per message at its measured weight but never below 2 KB. The running import's own size check below applies either way.
- **Running imports pause themselves.** After every batch an import checks the size. At 90% it sets itself to **Paused** (keeping its saved source password and cursor), shows why, and the primary admin gets the operational alert. **Resume** asks for confirmation while the database is still above 90%; a confirmed import stops again at 98%, so the database never fills completely, and from 98% neither Resume nor a new import is accepted (409 `DATABASE_FULL`) until space is freed. A job paused for more than 7 days is cancelled and its saved password erased.
- **Audit log index.** Migration 0087 adds `audit_logs_action_created_idx` on `(action, created_at)`. The Activity listing of one action (`GET /api/audit-logs?action=mcp.tool_call`) and the MCP tool call pruning (the five-minute slice and the daily backlog run) read only the rows of that action in their `created_at` range or order, instead of walking the whole `created_at` index through every other action. Until the migration is applied everything works as before, only slower on a large `audit_logs`; the index is not part of backups (it is rebuilt by the migration). `tests/audit-logs-action-index.test.mjs` checks the plans with `EXPLAIN QUERY PLAN`.
- **What to do.** Delete mail and empty Trash and Spam, take and download a backup first ([backups](#recovery-and-data-handling)), or move to a plan with a larger limit. Deleting rows frees space for new rows, but D1 may report the old size until it compacts.
- **Large bodies.** Imported and delivered HTML bodies over 16 KB (`BODY_OFFLOAD_BYTES`) are written to the Mail store at `bodies/<message id>.html` and the row records the key in `messages.html_body_key` (migration 0074), with `html_body` null and the text body kept for search; every reader goes through `loadMessageBodies` (`src/lib/email/bodies.ts`). Deleting a message deletes its body object, and switching the Mail store under Admin → Storage moves the bodies with raw mail and attachments (and **Delete old copies** removes them). If a body is out of reach when a mailbox is exported, the export stops and says how many messages it still had to read (503 `BODY_UNAVAILABLE` with `unread`) instead of writing them as text; try again. A body that is really gone from storage cannot come back, so its message is exported as text with the header `X-Kite-Body`, and the page says how many there are (response header `X-Kite-Text-Only`). A database backup carries `html_body_key` and `body_size` but not the object, like raw MIME and attachments: back up the Mail store too, or turn on [full backups](#full-backups), which copy the bodies with the raw mail and attachments. A restore without the objects shows those messages as their text body.
- **Tests only.** With `DATABASE_SIZE_TEST_HEADER=1` (set by the dev and e2e server only, never in a deployment) and outside production, the header `X-Kite-Test-Database-Size: used=<bytes>;limit=<bytes>` makes the admin size, the import estimate and the import start and resume checks use that size (`e2e/60-database-size.spec.ts`). Without the flag, or when `NODE_ENV` is `production`, the header does nothing.

### Worker placement

By default Cloudflare runs a Worker in the data center closest to the visitor. Most Kite requests make several D1 queries one after another, so each of them pays the distance from that data center to the database. `wrangler.jsonc` and `wrangler.jsonc.example` turn on [Smart Placement](https://developers.cloudflare.com/workers/configuration/placement/) (`"placement": { "mode": "smart" }`), which lets Cloudflare run requests closer to the database when it measures that this is faster. Deploys that keep their own `wrangler.jsonc` copy the block from the example. The self-hosted runtime has no placement.

- **What moves.** Only the `fetch` handler. The `email`, `queue` and `scheduled` handlers and the realtime Durable Object are not affected, and static assets are still served close to the visitor. Mail from Cloudflare Email Routing arrives in the `email` handler, but mail delivered over HTTP (the `/api/inbound` webhooks, such as those of Resend and Amazon SES) is an ordinary request and is placed like any other.
- **It may do nothing.** Cloudflare only moves a Worker to a location that already receives its traffic, needs consistent traffic from more than one location to decide, and needs up to 15 minutes after a deploy. A small install whose users are all in one place can stay where it was; that costs nothing. The gain is small when the visitors are already near the database.
- **Is it active?** With placement on, responses carry a `cf-placement` header: `local-XXX` ran near the visitor, `remote-XXX` was moved, and `XXX` is the airport code of the data center. Cloudflare says the header may be removed before Smart Placement leaves beta, so a missing header does not by itself mean placement is off. The [placement status](https://developers.cloudflare.com/workers/configuration/placement/#check-placement-status) in the Workers API is `SUCCESS`, `INSUFFICIENT_INVOCATIONS`, `UNSUPPORTED_APPLICATION` (placement made it slower and was reverted) or absent (not analyzed yet).
- **Did it help?** Workers & Pages → `kite` → Metrics shows a **Request duration** chart that compares placed requests with the 1% Cloudflare leaves unplaced, measured at the visitor's data center. Per route, query `kite_metrics` grouped by version (see [Compare before and after](#compare-before-and-after)). That needs the `METRICS` dataset binding, and `CF_VERSION_METADATA` for the version column: `wrangler.jsonc` has both, `wrangler.jsonc.example` neither. A deploy made from the example copies the `analytics_engine_datasets` and `version_metadata` entries and deploys them before turning placement on, because nothing is recorded for the time before. Kite's own `double1` duration is measured where the Worker runs, so it does not include the extra hop from the visitor to a moved Worker; use the Request duration chart or the browser's network panel for what a person waits. For the platform's own wall time, open Observability, filter `$workers.event.request.path` on `/api/messages` and chart the median and p95 of `$workers.wallTimeMs`; Workers Logs are kept for 7 days on Workers Paid and 3 days on Workers Free, so take the old figures within that time.

  ```sql
  SELECT blob7 AS version, SUM(_sample_interval) AS requests,
    quantileWeighted(0.5, double1, _sample_interval) AS p50_ms,
    quantileWeighted(0.95, double1, _sample_interval) AS p95_ms
  FROM kite_metrics
  WHERE index1 = 'http' AND blob3 = '/api/messages' AND blob6 = 'GET' AND timestamp > NOW() - INTERVAL '7' DAY
  GROUP BY version ORDER BY version
  ```

- **Side effects of a moved request.** A realtime Durable Object is created near its first caller, so one made for a new user may sit near the database instead of near that user (existing ones do not move). Rate limit bindings count per data center. Outbound calls made during a request, such as a connection test or the remote image proxy, leave from where the Worker runs.
- **Turning it off.** Set `"mode": "off"` and deploy. That is the reliable way back: do not count on removing the block, or on reverting the change that added it, to switch placement off.
- **Pinning it.** An operator who knows where the database runs can use a [placement hint](https://developers.cloudflare.com/workers/configuration/placement/#configure-explicit-placement-hints) instead. It names a cloud provider's region near the database (`aws:`, `gcp:` or `azure:`, for example `"placement": { "region": "aws:us-east-1" }`), not a D1 location hint such as `weur`. Change it again if the database moves.

### D1 read replication

Every browser request runs on a D1 session (`withSession`, `src/lib/d1-session-utils.ts`, wrapped around the fetch handler by `src/lib/d1-session.ts`; ported from upstream Mailflare #268). The session starts at the bookmark the browser's last response left in the bookmark cookie (`__Host-kite_d1_bm` over https, `kite_d1_bm` on plain-http development; HttpOnly, SameSite=Lax, path `/`, `Secure` over https). Once read replication is on, D1 may answer reads from a replica near where the request is handled (near the visitor, unless [Worker placement](#worker-placement) moved it) while that browser still sees everything it wrote itself. With replication off (the default) a session answers exactly like the binding, so nothing changes until you turn it on.

- **Turning it on.** Cloudflare dashboard → Storage & databases → D1 → your Kite database → Settings → Read replication → Enable. No deploy and no change to `wrangler.jsonc` is needed, and turning it off again is just as safe.
- **Which bookmark is stored.** A response stores the session's newest bookmark only when it is newer than the one the browser sent, so any request that wrote (whatever its HTTP method: an OAuth callback, a GET that creates the personal mailbox) moves it forward, and a slow read never moves it back. Bookmarks are ordered by their counter groups; one Kite cannot order is only stored after a write. A malformed cookie is ignored and replaced. When D1 refuses the bookmark (in `withSession`, or on a query before the session has answered once), Kite opens a new session on the primary and re-runs only the refused statement (a statement that was in flight on the refused session at the same time re-runs too); the handler itself is never run again, and the response replaces the cookie.
- **What stays on the primary.** Sign-in (`/api/auth/*`), first-run setup, the seed endpoint, the migration status and the migration runner (`/api/migrations/*`, `/api/admin/migrations`) start their session on the primary, and the session, account-switcher and API key lookups behind every signed-in request always read the primary (`primaryDatabase`), so a session or key revoked on another device or an account just disabled is refused at once. The migration runner reads `d1_migrations` from the primary wherever it is called, and a request that applied migrations sends the browser's next request to the primary, because its session bookmark does not cover the schema change.
- **Realtime refreshes.** New mail and queue work are written outside the browser's session. When the realtime hub announces a change, the message list and counts refetches send `X-Kite-Read-Primary: 1` for 5 seconds and are served by the primary.
- **No session, no cookie.** Requests with an `Authorization` header (REST `/api/v1`, JMAP, MCP, OAuth clients), inbound mail webhooks (`/api/inbound*`), public links (`/d/*`, `/api/public/*`, `/api/shared-files/*`), the public booking and contact pages (`/book/*`, `/c/*`), the remote image proxy and the realtime upgrade use the raw binding and never get the cookie: API clients cannot carry a bookmark between requests and would otherwise miss their own writes, and public pages promise to set no cookies.
- **Outside the fetch handler.** The email, queue and scheduled handlers, the realtime Durable Object and the Node runtime (one local SQLite file, no replicas) keep using the primary. Isolate caches over the database (module state, the storage config, schema checks) are keyed on the raw binding (`databaseKey`), so every request's session shares them. Module state and the storage config fill that cache from the primary, so a lagging replica can never put an old value in front of everyone in the isolate for the 30-second TTL.
- **Eventual consistency that remains.** Writes made by someone else, a mailbox share or module access just revoked, writes from background work a request left running (`waitUntil`), and a restore can reach a replica a moment later. Two writes sent in parallel from one browser each store their own bookmark, and the browser keeps whichever response arrives last; the next read may then miss the other write for a moment. Other users' first requests after a migration can reach a replica that has not applied it yet for the same moment; the schema checks behind features that wait for a migration are cached per isolate once they pass, so during that moment such a request can fail once (`no such column`) instead of taking the not-yet-migrated path. Reloading fixes it.

### D1 result size limit

Since 4 November 2026 D1 fails any query whose result is larger than 50 MB ("D1 query result exceeded the maximum response size limit of 50 MB"); the REST import and export are not affected. A stored message row is at most about 0.5 MB (text body 450 KB, inline HTML 16 KB, see [Inbound mail limits](#inbound-mail-limits); 1.35 MB for HTML stored inline before migration 0074) and D1 caps any row at 2 MB, so only queries that return many message bodies at once can come near the limit. Kite keeps every such query under about 10 MB (a batch is at most 8 MB, plus the one row that crosses it):

| Query | Rows per result | Worst case | Bound |
| --- | --- | --- | --- |
| Backup export (`readTablePage`, `src/lib/backups/export.ts`) | up to 100, cut after 4 MB of stored row bytes | about 6 MB (4 MB plus one 2 MB row) | rows and bytes (`EXPORT_PAGE_BYTES`) |
| Mailbox export (`src/lib/export/mbox.ts`) | metadata 100 rows without bodies; bodies in batches of at most 8 MB or 50 ids | about 10 MB | keyset pages, then `withStoredBodies` (`src/lib/messages/body-batches.ts`) |
| Conversation view (`src/lib/email/thread-view.ts`) | up to 200 messages | about 10 MB | metadata, then bodies in batches (`withStoredBodies`) |
| JMAP `Email/get` (`loadMessages`, `src/lib/jmap/emails.ts`) | up to 200 ids | about 10 MB | metadata, then bodies in batches |
| `GET /api/v1/messages` | up to 100 | about 10 MB | metadata, then bodies in batches |
| `GET /api/drafts` | up to 100 | about 10 MB | metadata, then bodies in batches |
| Assistant `list_emails` and `search_emails` (`src/lib/agent/tools.ts`) | up to 51 | about 10 MB | metadata, then bodies in batches |
| Assistant thread reads (`agentThreadRows`: `get_thread`, draft generation) and `recentModuleMessagesFromSender` | up to 21 and 25 | about 10 MB | metadata, then bodies in batches |
| Templates (`GET /api/templates`) | up to 200 | about 10 MB | metadata, then bodies in batches |
| Thread summaries and the writing-style backfill | 20 bodies each | about 10 MB | row limit (`SUMMARY_FULL_MESSAGES`, `BACKFILL_PAGE`), bodies in batches |
| Object copy and storage migration walks (`objects.ts`, `migration.ts`) | 20 and 50 | key and id only | row limit |
| Restore | reads backup files from the Mail store in 2 MiB pages, not D1 | none | not a D1 read |
| Lists, search, counts, Activity, audit log, Drive, contacts, admin overview | `limit` on every query, narrow columns (no bodies) | well under 1 MB | row limit |

`withStoredBodies` leaves out a row that was deleted between its two queries. When adding a query that returns message bodies for more than a handful of messages (a handful is about 10), select `messageColumnsWithoutBodies` and read the bodies with `withStoredBodies`; a query over a row cap above 20 that selects whole message rows is a bug.

### Inbound mail limits

Every message is checked before it is parsed and before anything is stored, so a crafted message cannot exhaust the Worker's CPU or memory, or block the Node process (Mailflare #214, #217, #219).

- **Structure.** `parseRawMime` (`src/lib/email/parse.ts`) runs a linear byte scan first (`mimePreflightReason`, `src/lib/email/mime-preflight.ts`) that reads the parts as postal-mime 4.2 will (the first of a duplicated header wins, a line that is neither a field nor a fold ends a header block, boundaries match outermost first, only boundaries of multiparts still open count; `tests/mime-preflight.test.mjs` holds it against the parser's own tree), and gives postal-mime its own caps: a header block of at most 64 KiB, 2 MiB of headers across the message, at most 1,000 MIME parts, a multipart nesting depth of 20, and at most 150,000 lines of decoded text. Lines cost memory only where postal-mime decodes a part as text, about 64 bytes per CRLF: inline `text/plain` and `text/html` parts and calendar parts, counted after base64 or quoted-printable decoding, since a 25 MB message can hold 9 million decoded CRLFs on a few hundred thousand raw lines. Attachments and attached messages are one range of the raw message to the parser and do not count, however many lines they have. 150,000 lines of 78 characters, as text, HTML or both, pass the sanitizer and the snippet in a 64 MB heap (#245). The sanitizer has bounds of its own, whatever the line count: it follows at most 512 open elements (where browsers stop nesting too), and past that it closes what it opened and keeps the rest as plain text, at most 250,000 characters of it. A tag with more than 1,024 attributes or 262,144 entities in them keeps its text and loses its attributes. Its output stops at 8 million characters, plus up to about 2 MB for the last piece of text, the closing tags and that plain text; this is twice the largest HTML body that is decoded (below), so only a body that grows when escaped reaches it. A tag's attributes share that limit, and those that do not fit are left out. A multipart whose boundary parameter could be read in more than one way (named twice, an RFC 2231 `boundary*` form, a backslash) is refused. An attached message (`message/rfc822`: a forward as attachment, the posts of a digest) is kept as an attachment instead of being parsed again inline. Every caller goes through it: the Worker `email` handler, the relay webhook, the SMTP listener, Resend and SES, the inbound queue, imports, JMAP `Email/import` and automatic reading.
- **Refused at the edge.** A message over these limits is refused before it is stored, with a reason starting "Message rejected:": `setReject` on Workers and the relay, `552` from the SMTP listener, and dropped for Resend and SES, which cannot refuse after accepting. A message the parser cannot read fails the same way on every retry, so it is refused the same way ("Message rejected: the message could not be read as MIME.", `554` from the SMTP listener); only running out of memory while parsing (a `RangeError`) is treated as temporary at the edge: the SMTP listener answers `451`, a provider webhook fails so the provider retries. A parse error in the queue is retried with the raw object intact. A message over the limits that still reaches the queue is dropped with its raw object instead of being retried (`reason: "unparseable"`; a connected account gets a note).
- **Attachments.** At most 10 files and 25 MB in total, as before; attached messages (`message/rfc822`) do not count toward the 10 files, so a digest with many posts or a message forwarding several others is not refused.
- **Long bodies.** `parseRawMime` decodes at most 2 MiB of the text parts and 4 MiB of the HTML parts of a message (`MAX_DECODED_TEXT_BYTES`, `src/lib/email/mime-body-utils.ts`), counted after base64 or quoted-printable and before the bytes become a string. The part that goes over is cut at its last line end, or else at the limit, moved back to a character boundary when the part is UTF-8 or names no charset, and later parts of that format are left out; nothing is refused for its body size. A string holds two bytes per character as soon as one character is outside Latin-1, and decoding, the sanitizer and conversion each keep a copy for a while: 24 MB of such HTML needed about 120 MB of heap before, and every 24 MB body shape now parses within a 48 MB heap in Node (`tests/decoded-body-bounds.test.mjs` holds them to 64 MB), which leaves a Worker room for the raw message and its decoded parts. A cut body ends with a note, inside the root direction element of the HTML, saying the rest is in the original message, and **Show original** downloads all of it from the Mail store. Only a body that holds cut content gets the note: a cut text alternative leaves the HTML one as it was. Delivery still stores at most 450 KB of the text (below), keeping the note at its end. Mail import stores the cut bodies too, since it keeps the raw message as well; JMAP `Email/import` refuses a message with a cut body (`tooLarge`), because a draft is sent from its stored bodies. A calendar part (`text/calendar` or `application/ics`) is an attachment that postal-mime decodes whole into a string to store it as UTF-8, outside this limit, so `parseRawMime` lets it do that only up to 1 MiB of decoded bytes (`MAX_DECODED_CALENDAR_BYTES`). A larger one is kept as a plain attachment: its decoded bytes as sent, in its own charset and line ends, still listed as a calendar file. It never becomes an invitation card, which the invitation reader already refuses past 256 KB (`ICS_MAX_BYTES`), so every part that can become one is read as before; real invitations are a few kilobytes. A 24 MB calendar part with one character outside Latin-1 needed about 112 MB of heap and now needs what any 24 MB attachment needs (40 MB; `tests/calendar-part-bounds.test.mjs` holds it to 64 MB). The preflight still counts the lines of every calendar part toward the 150,000.
- **Text and HTML side by side.** A text part beside an HTML part outside `multipart/alternative` is normally also rendered in the other format, so both bodies hold both. When those parts together cost more than `MAX_BODY_CONVERSION_COST` (6 million, `src/lib/email/mime-body-utils.ts`: a character counts 1, or 2 in a part with any character outside Latin-1, and 8 more when conversion replaces it, which in HTML includes the line ends and the first character of each run of spaces and tabs; an `&` in HTML counts 24 more), the parts stay in their own format instead and the message is stored as usual. At that cost conversion fits a 56 MB heap.
- **No such recipient.** An address with no active domain, mailbox, alias or catch-all is refused at the edge with "No such recipient here" instead of being stored and dropped by the queue. Only a lookup that worked counts: when the routing lookup fails (D1 unavailable), the message is still stored and the queue resolves it again, so mail is never lost to a lookup error.
- **Stored fields.** Delivery caps what goes into the row (`boundParsedEmail`, `src/lib/email/inbound-limits.ts`) so it stays well inside D1's 2 MB row limit: the text body at 450 KB of UTF-8 (a cut one ends with the same note as a long body), the subject at 998 characters, address lists at 8,000 characters (cut after a whole address), Message-ID and In-Reply-To dropped when longer than 512 characters, the newest 20 References, and an over-long From replaced by the envelope sender. HTML over 16 KB goes to the Mail store (see [Database size](#database-size)); before migration 0074 it is cut at 900 KB instead. The raw message keeps everything. The sender's contact is updated on a best-effort basis, so a contact that cannot be written never fails the delivery.
- **Reply splitting.** Splitting a body into a reply and its quotes works on one array of lines, keeps at most 32 levels of nested quotes (`MAX_QUOTE_DEPTH`, the rest stays as text in the deepest one) and reads lines of at most 1,000 characters as "wrote:" or header lines, so that cost stays linear in the message whatever its lines look like. The snippet reads only the newest level, word by word up to its length.
- **One message per queue invocation.** The Worker consumer of `kite-inbound` takes one message per invocation (`max_batch_size: 1` in `wrangler.jsonc`). A batch runs its messages one after another in one invocation and shares its CPU time (30 seconds by default, no `limits.cpu_ms` is set) and memory, so a message that ran out of either used to send the other mail of its batch to a retry, and after `max_retries` (3) only its raw object was left. Queues bills per message operation, not per batch, so this costs no extra queue operations; more invocations each start with the same per-batch work (the pending-migrations check). It also runs at most 10 invocations at once (`max_concurrency: 10`). Unset, Queues scales a consumer with a backlog to 250 concurrent invocations, and a connected account's first sync hands over up to 200 messages per run (`SYNC_MESSAGES_PER_RUN`), each of which writes to the same D1 database, which runs its queries one at a time: hundreds of them at once mostly wait on D1, and the ones that wait too long fail and go to a retry. At 10, such a burst drains in well under a minute at a second or two per message, so mail arriving meanwhile waits about that long. Raise it in `wrangler.jsonc` if many accounts sync at once and the backlog grows; the agent consumer has no cap. `kite-outbound` takes one message per invocation too (`max_batch_size: 1`), for the same reason: it mixes sends, webhook retries, backup runs, restore and storage migration batches and attachment storage jobs, so a slow one no longer holds up the rest of its batch for a retry it did not need; the agent consumer already took one. It keeps the same `max_concurrency: 10` cap as inbound, since its jobs write to the same one D1 database. Queues bills per message operation, not per batch, so this costs no extra queue operations there either. There is no dead-letter queue: mail the queue gives up on stays as its raw object in `inbound/` for the week before the sweep below. A dead-letter queue would need a new queue created in Cloudflare first. The Node runtime has no batches: each queue delivers up to five messages at once, each with its own retries.
- **Raw objects nothing references.** Raw MIME is written to `inbound/` in the Mail store before the queue sees it. The queue deletes it again when it stores nothing (no route, a reject rule, no mailbox), unless a stored message already names it; a thrown error keeps it for the retry.
- **Failed forwards.** A forward rule without a copy only lets a message reach the queue when the forward itself failed (Cloudflare refused the destination, the SMTP relay was down), since the Worker and the SMTP listener store it then rather than lose it. The queue delivers it to the rule's mailbox when the rule names one, and otherwise keeps the raw object and logs `Forward … failed and the rule has no mailbox; raw kept at inbound/…` as an error: recover it from the Mail store within the week before the sweep below removes it. Resend and SES cannot forward, so a forward rule without a copy drops their message without storing it.
- **Queue message size.** The queue message carries the sender's header map, and Cloudflare Queues refuse a message over 128 KB. It is sent as JSON (`contentType: "json"`), so the queue stores the UTF-8 that is measured. One over `INBOUND_QUEUE_PAYLOAD_LIMIT_BYTES` (120 KiB of JSON, counted as two bytes per character when any character is above U+00FF, `src/lib/email/inbound-queue-utils.ts`) is refused before anything is stored, with "Message rejected: the message headers are too large to receive." (`setReject`, a reject decision for the relay, `550` from the SMTP listener), since every retry would fail the same way.
- **Daily sweep.** At 02:00 UTC (`sweepOrphanedRawMail`, `src/lib/email/raw-sweeper.ts`, Workers cron and Node scheduler) Kite deletes `inbound/` objects older than **7 days** that no `messages.raw_r2_key` and no pending self-hosted queue message names: mail Kite stopped trying to deliver after six days, a crash between storing and enqueueing, a failed forward nobody recovered. An object whose upload time cannot be read counts as new. It walks the prefix in key order from where the last run stopped (`system/raw-sweep.json` on the default store), at most 20,000 objects a run, never deletes outside `inbound/`, and skips the whole run while a Mail-class storage migration or a restore is running. **After upgrading**, the first runs work through the existing `inbound/` history, oldest first and up to 20,000 objects a day, and delete every old object no message references (left over from before this sweep existed); referenced raw mail is never touched. Logs: `email.raw_sweep` (scanned and removed counts, and the first and last removed key), `email.raw_sweep_skipped` (the reason) and `email.raw_sweep_failed`. Deleting `system/raw-sweep.json` makes the next runs start from the oldest object again.
- **Resend recipients.** `resendRecipients` (`src/lib/email/provider-intake-utils.ts`) takes `received_for`, `to`, `cc` and `bcc`, because Resend's docs do not say which are envelope recipients or whether one message can produce more than one webhook. These can come from headers the sender wrote, so `intakeProviderMail` takes only addresses on domains whose receiving provider is Resend, at most 50 of them (the SMTP limit), and logs `email.provider_recipient_dropped` with the domain for an address on a domain that receives elsewhere, which can happen for a while after a domain moves off Resend; `email.provider_recipients_capped` when the limit cut the list. SES passes the SMTP envelope and has neither restriction. The raw object's key is derived from Resend's email id, the recipient and `created_at` (`providerRawKey`), so a webhook retry overwrites the same object, the queue skips a mailbox that already stored from it (`storedFromRaw`), and a concurrent copy does not insert a second row, as the row id comes from the key. A message with no readable `created_at` gets a fresh key and no such protection.
- **Resend headers.** Resend hands over no header map, so one is read from the message (`readProviderHeaderMap`, `src/lib/email/provider-headers-utils.ts`): the first value of each header, at most 200 headers of at most 2,000 characters, without `Authentication-Results`, ARC, `Received`, `Received-SPF`, `Return-Path` or `X-SES-*`. Auto-reply suppression, mailbox rules and automatic reading then see `Auto-Submitted`, `Precedence` and `List-Id`; authentication stays unknown, as before.

### Temporary failures and retries

Kite refuses a message permanently only when every retry would fail the same way: the size and attachment limits, unreadable MIME, a queue message over the size limit, an address nothing routes and routing-rule rejects. A failure that a retry can fix (the Mail store, the queue, the server behind the relay unreachable or timing out) is reported as temporary, so the sender's server tries again, usually for four to five days, instead of bouncing the message:

- **Worker.** The `email` handler throws. **Cloudflare does not document which SMTP reply the sender gets when an Email Worker throws.** Kite relies on upstream Mailflare's observation (Mailflare #281) that Email Routing answers with a temporary failure. `setReject` is documented as a permanent failure. The relay behaves the same way.
- **SMTP listener.** `451` for any failure while receiving the message (`server/runtime/smtp.ts`).
- **Resend and SES.** The webhook fails, so the provider retries.

The handler deletes the raw object it wrote when the queue send fails, so a retried message does not leave a 25 MiB object behind for each attempt.

#### When the file storage cannot be reached

Work that waits for the Mail store goes on by itself, once, when the store is back. The queue tries a message four times within about half a minute; the last of those tries queues it again for later (`src/lib/email/queue-wait-utils.ts`: after five minutes, then a quarter of the time it has waited, at most an hour). It goes by any error, not only the storage's.

- **Received mail** is tried for six days (`runInboundQueueMessage`, log `inbound.waiting`), a day less than the raw message is kept. Then Kite stops, logs `inbound.given_up`, writes the audit row `email.receive_given_up` with the raw object's key and raises the alert "Received messages Kite could not deliver and stopped trying"; the raw object can be recovered until the daily sweep removes it. The sender is not told, because their server handed the message over. A message whose rule only forwards, without a copy or a mailbox, is not forwarded from the queue; it is reported the same way at once. New mail during an outage that cannot be stored at all is refused as temporary, as above.

  | Way in | Before | Now |
  | --- | --- | --- |
  | Worker (`email` handler), relay, SMTP listener, Resend, SES | Dropped after about 30 seconds; the raw object was swept a week later and nobody was told | Delivered once the store is back, within six days, else an alert |
  | Connected accounts | The same, with a note on the account; the message stayed at the provider | The same as above; the account says that Kite keeps trying, and after six days that it could not deliver the message |

- **Mail waiting to go out** (scheduled, held for Undo, or retried for a connected account) is tried for 24 hours (`runOutboundQueueMessage`, log `outbound.waiting`). The five-minute cron then marks it failed (`failOverdueSends`), so its author hears of it and can move it back to Drafts. The text asks them to check first, because after a restore the mail may have gone out after the backup was made. When the queue refuses to take the mail again, it is marked failed at once. **Send now** that has to give the mail back queues a new message for it first. The cron never sends anything. A queued message without a job is offered as unsent only while a finished job would still be there (a day less than the 30 days `outbound_jobs` are kept); after that Kite says that it does not know. A send already handed to the provider is never repeated.
- **Requests to the assistant by email** keep their message and are tried for 24 hours; then the sender gets one reply that it could not be read. The five-minute cron queues requests older than 25 hours once more, for one whose queue message was lost (`resumeLeftBehindRequests`). When the message of such a request cannot be read (gone, refused or still out of reach), it ends without a reply (`raw_missing_no_reply`, `raw_unreadable_no_reply`, `storage_unreachable_no_reply`): after a restore the row may be older than the answer Kite already sent. A request whose message is archived gets its reply at once (`raw_unreadable`).

**What reads or cleans up stored files** never takes a file that is out of reach for one that is gone. A store is out of reach while its requests fail, while Kite may not or cannot use it (its name does not resolve, its endpoint is refused) or while its settings cannot be read.

**One file the store does not hand over.** After a read that fails, Kite asks the store one other question (a lookup beside the key, `<key>.kite-check`). When the store does not answer that either, it is out of reach. When it does, Kite reads the file once more; if that fails too, it is the file (archived, damaged, an encryption key that was disabled) or a store that is half away, where lookups work and reads fail. Kite cannot tell those apart, so there are two rules (`reachObject`, `src/lib/storage/out-of-reach.ts`):

- **Work that has to end** goes on without the file (`ObjectUnreadableError`): a download answers 500 with "The file storage does not hand over this file", an export takes the text of the mail, and reclaim, separate copies, the sender recheck, the check of stored files and a full backup count it as failed or refused and end. Nothing is deleted because of it.
- **Work that can wait** goes on waiting: waiting mail (24 hours), received mail (six days), requests to the assistant (24 hours) and both restores. Only the store's own answer that it is this object ends that wait (`ObjectRefusedError`): the code `InvalidObjectState` (archived). A bare 403, a 5xx, a lost connection or an R2 error never does, and neither does a `KMS.` code: the encryption key is normally that of the whole bucket, and it can be enabled or connected again. After such an answer a waiting mail fails at once and says why, a request to the assistant gets its reply, a restore of mail files goes on past the file or that part of its list, and a restore of the database that is halfway goes back to the safety backup. Received mail whose own raw message is refused is still tried for six days, without holding up other mail.

A read that works costs nothing extra; one that fails, three further requests at most. A lookup that has no answer after 15 seconds counts as no answer: the store is out of reach, and the file is never taken for gone because of it. For the next minute, or until that store answers again, other lookups of it get one second, so a page or an app that asks for many files does not wait 15 seconds for each. The queue that deletes files has longer limits of its own. A store that answers the read itself with 401, 408, 425, 429 or 503 is out of reach without a further question. Mail apps (JMAP) and `/api/v1` reading a stored body are the exception (`reachObjectOnly`): some stores answer 503 for one damaged object for good, so there such an answer is followed by a lookup too, and by another read when the store does answer; only when it does not, the app is told of an outage. A key that may not list the bucket gets 403 on the lookup instead of "not there", so for Kite that store does not answer: reclaim and separate copies then stop at the first file they cannot read, as in an outage. Give the key permission to list.

- **Downloads** (attachments, **Download all**, original source, shared files, Drive, public Drive links, JMAP blobs, remote pictures of a mail whose HTML is in the store) answer 503 with "The file storage cannot be reached right now. Try again in a moment.", `Retry-After: 30` and `Cache-Control: no-store`. A file that is really gone is still a 404. One that breaks off after it started is cut off, as any download is. A message still opens, without its unsubscribe button.
- **Mail deleted for good** (a mail, **Empty trash**, the retention purge, a mailbox, a draft, an import that is undone, JMAP) goes from Kite at once, also in an outage. The files the storage did not delete go on the outbound queue as `mail.delete_objects`, with their keys and the stores that did not answer (`deleteObjectsOrLater`, `src/lib/email/object-deletes.ts`, log `attachment.delete_waiting`), and are deleted when the store answers again: after five minutes, then a quarter of the time waited, at most an hour. On Node one such message runs at a time and waiting mail goes first, so a storage that hangs does not hold up sending. Before every try Kite asks the database again, and a file that a mail, a waiting send or a restored row uses by then is kept; while a database restore runs nothing is deleted. After 14 days, when the store was removed from Kite, or when the queue does not take the message, Kite stops and writes the audit row `email.files_left_in_storage` with the store's id and the keys (log `attachment.objects_orphaned`). **Activity** in the admin area lists it as "Files left behind", and the primary admin reads the keys with `GET /api/audit-logs?action=email.files_left_in_storage`. A release from before this one does not know these queue messages and drops them, so files that still wait when you roll back stay in the store. Kite tries, and logs, at least once an hour while something waits: storage that has been back for two hours without that log line is a good sign, but no proof, because a busy queue can deliver later and new deletes can join it. Nothing lists what still waits, so a rollback soon after an outage means accepting that some files of deleted mail may stay in the store.
- **Replying and forwarding** in Kite. A message whose large HTML is out of reach opens as its text. A reply or a forward made from it asks for the message once more; when the HTML still does not come, it quotes the text, and the composer says so with **Try again**, also after the draft was closed and opened again. **Try again** replaces only the quote, never what was written. When the HTML is gone for good, Kite says that once and the quote stays text.
- **Mail apps and the API** are told to come back, and do not get the plain text of a formatted mail in place of its HTML, because an app may keep it for good. When the storage answers but refuses one body (a disabled key, a damaged file, a storage that is half away), they get the text of that mail, so it holds up nothing else: the API marks it, the Mac app asks for the whole mail again a few times, and another mail app may keep the text. See [Files that are out of reach](api.md#files-that-are-out-of-reach). In a storage that is removed from Kite the body counts as gone, and the text is the answer.
- **Spam reports** move the mail at once and learn from its text. What only the HTML says (the hosts of its links, its markup) is learned once the storage answers, from the queue message `spam.learn_rest`; after 24 hours it stays at the text. Undo takes back both.
- **Money Watch** reads an invoice again when its PDF is out of reach: automatic reading tries the mail three times within about half a minute, and **Scan last 90 days** waits at that mail, for a day at most, then counts it as passed over. After a longer outage that scan finds the payments automatic reading missed.
- **Drive** deletes nothing it cannot reach: **Delete forever** answers 503 (`FILES_NOT_DELETED`) and keeps the items whose file the storage did not delete, and the daily purge keeps those items for a later run (log `drive.purge_waiting` with their number). A store may never come back, so there is a way out. The person who deletes is asked "Delete anyway?" and can go on without the storage; the purge gives up 14 days after an item's time was up. An unfinished upload cannot be cancelled during an outage and counts toward the quota until the purge removes it. In the same step as the rows go, the objects that may stay behind are written to the audit log as `drive.files_left_in_storage`, with the store's id and their keys (at most 100 a row; for an unfinished upload also its upload id under `uploads`, because its parts have no key of their own yet), so you can remove them by hand when the store is back. **Activity** in the admin area lists them as "Files left behind", and the primary admin reads the keys with `GET /api/audit-logs?action=drive.files_left_in_storage`. After that these files no longer keep the store from being deleted under **Admin → Storage**. A file that a cold storage sweep moved there still does, also when its Drive item is gone: its row in `object_locations` stays, and deleting the store answers 409 "Objects a cold storage sweep moved here are still on this store; move them back first". For a store that is gone for good there is no way around that in Kite yet. It asks the store the file's row names. After a restore that row can name the store the file was on before cold storage moved it; deleting it then removes the row and leaves the cold copy behind.
- **Attachment storage** (**Reclaim space** and the other jobs): a batch that meets an outage stops before the item it could not read and tries again after a minute; like any batch, five failures in a row end the job, and starting it again goes on with what is left. The check of stored files reports them as `unreachable`, never as `missing`, and files the store does not hand over as `refused`. Nothing is missing for certain only when `missing`, `unreachable` and `refused` are all 0. In a job such a file counts as failed, and the job goes on and ends.
- **The mailbox export** answers 503 and downloads nothing. A message whose HTML the store does not hand over goes in as plain text, marked with an `X-Kite-Body` header and counted on the page; while a store is half away that can be every message, so try again when the count is high.
- **Automatic reading** tries a mail again and reads it without its headers on the last try, so an outage never leaves it without a warning about phishing.
- **The daily sweep** of raw mail is skipped (log `email.raw_sweep_skipped`, reason `storage_unreachable`).

**Repeats are stored once.** An attempt can fail after the message was already stored: the relay timing out while the server finished, an unreadable answer or a proxy error after intake, or one recipient of several failing at the SMTP listener. The sender then delivers the message again with a new raw object. Before storing, the queue (`redeliveryOf`, `src/lib/email/redelivery.ts`) looks at the five newest messages of the same mailbox that match all of these:

- received through intake (`inbound/` raw objects) in the last six days;
- the same Message-ID, found through the `messages_provider_message_idx` index;
- not filed as spam, not suspicious, and without a failed DMARC, SPF or DKIM check or the phishing pattern among its signals (`SUSPECT_SIGNAL_IDS`, matched by signal id). A forged copy sent ahead of the real message must not hide it, also when the sender's domain publishes no DMARC policy.

A repeat is one of them with the same envelope sender and recipient and the same fingerprint, both read from the raw object's metadata. The fingerprint is a digest of the Date and Subject fields and the body; the rest of the header block is left out because hops add fields to it. Intake stores the fingerprint with every raw object; for objects stored before that, the earlier message is read and fingerprinted. A match is logged (`Inbound message for mailbox … repeats …; not stored again`) and the new raw object is deleted. Some messages are never taken for a repeat:

- one that only shares the Message-ID, since anyone can make one up;
- one from a sender that reuses a fixed Message-ID and body (a NAS alert, a cron job), because each copy has a new Date;
- mail without a Message-ID or without a Date, which is not compared. Intake stores `none` as the fingerprint of a message without a Date.

**Forwards.** A forward rule without a copy forwards first and stores nothing once the forward went out. Kept copies (a forward rule with a copy, account forwarding) are forwarded only after the message is stored and queued, and a failure from then on is logged but never thrown. A failed attempt therefore never forwarded, and its retry forwards once. The relay forwards only after the server answered, so the same holds there. Duplicate forwards can still happen:

- With the SMTP listener, a message for several recipients forwards for the recipients already handled again when a later recipient fails and the sender retries.
- When the queue accepted a message but the send still reported an error.

On the relay, a forward rule without a copy whose forward fails is retried until it goes out; a destination Cloudflare refuses for good is retried until the sender gives up and bounces.

### Full backups

**Include mail files** under [Admin → Backups](/backups) (off by default; `backup_settings.include_objects`, migration 0081) makes every backup, manual or scheduled, also copy the objects the mail lives on: raw MIME (`messages.raw_r2_key`, synced mail of connected accounts under `external/` included), attachments (`message_attachments.r2_key`) and offloaded HTML bodies (`bodies/<message id>.html`). Drive files are not included. Attachments are walked by distinct key and only for rows with an object of their own (`ATTACHMENT_OBJECT_ROWS_SQL`): a file served from its raw message (`raw:<id>`) travels inside that raw message's copy, and an object several rows share is copied once, so storing attachments once makes full backups about a third smaller too.

- **Where.** The copies go to `backups/objects/<YYYY-MM-DD>-<backup id>/files/<original key>` in the store routed for Backups, read from wherever the Mail class reads (active, previous, then default store, through `getStorage`). Each batch writes a manifest part `manifest/<n>.json` (`{ objects: [{ key, size }], missing: [key], failed: [key], unreachable: [key], unchecked: [key], changed: [key], kept: [key] }`, where `unreachable` are those of `failed` whose storage was out of reach, `unchecked` and `changed` name files of `objects`, and `kept` copies that were found and could not be checked; the last four only when they name a file), and the end writes `manifest.json` (`format: "kite-backup-objects"`, the database backup's key, counts and bytes).
- **One run per backup.** A queue may deliver a message twice, also at the same moment, so the delivery that exports a backup first claims its row (`claimBackupRun`, `src/lib/backups/run-claim.ts`): `status` goes to `running` with a new `started_at`, over the exact state it read, and what it writes at the end counts only while the row still has that `started_at`. A failure never changes a backup that finished or that another delivery works on, and an export that lost its row is removed again (`backup.run_superseded`). A delivery that finds the backup held for less than 15 minutes comes back after that time (`backup.run_held`), twice at most, and takes over when the holder died; after 30 minutes without either, the five-minute check marks the backup failed. A message for a finished or deleted backup does nothing.
- **How.** A full backup is marked `pending` in the same statement that marks its export completed. The database export finishes first and the backup is usable at once; a copy that cannot even start (a queue or D1 error) marks only the copy failed, never the database backup, and a `pending` backup whose runner died before starting the copy gets it from the five-minute check two minutes after its export finished, so a full backup never silently stays database-only. A start that finds nothing to start is logged (`backup.objects_start_skipped`), and when the row knows of no mail files at all the copy is marked failed (`backup.objects_not_started`), so the backup shows as incomplete with **Retry copying**. The copy then runs on the outbound queue (`backup.objects.copy`, `src/lib/backups/objects.ts`), at most 20 objects or 128 MB per message, which keeps a consumer batch of five messages well under the 1,000 subrequests an invocation may make. Its position, totals, step number and lease live in `backups.objects_cursor`: a message names the step it is for, so a duplicate or late message is dropped, and a delivery that finds the step leased by another is queued again for after the lease (10 minutes) instead of running beside it. A copy that is already there is not made again when it holds the bytes of its original (see **Checking a copy** below), and raw mail is walked by key, so a raw object several messages share (copies in other mailboxes) is copied and counted once. `backups.objects_status` is `copying`, then `completed` or `failed`; objects the database names but no store holds count as missing, and objects that cannot be read, reached or written count as failed (`objects_failed`) while the rest of the batch goes on (see **Missing, failed and incomplete** below). A copy whose heartbeat (`objects_updated_at`) is older than 30 minutes is marked failed by the five-minute cron and the Backups page, with "Copying the mail files was interrupted before it finished". A step that cannot write its list of files, or fails as a whole in another way, is tried again after 5 minutes, three times in a row at most; then a first copy is marked failed with the reason on its row, and a backup that already had all its files looked at stays as it was. **Retry copying** goes on from there. Only the list of a first copy may go to the default store while the Backups store is out of reach; a list that may exist already is never written beside itself.
- **Missing, failed and incomplete.** An object counts as missing only when it is surely gone: every store that could hold it was asked (`foundOrGone`, `src/lib/storage/out-of-reach.ts`). While a store is blocked, its name does not resolve or the storage settings cannot be read, an object that is not found is a failed one, marked out of reach. A copy that ends with failed objects tries them again by itself after 5 and after 15 more minutes, from its own manifest, so mail deleted in the meantime keeps its files in the backup; during those waits the backup can already be restored or deleted, which ends the waiting. What still fails then leaves the backup **incomplete**: its row says how many files miss and why, **Show missing files** names up to ten of each kind (by subject or file name, only for mail the admin can open), the overview shows a warning and the "Incomplete backups" alert fires. The next scheduled backup copies everything again. Files that are really gone are shown apart and do not make a backup incomplete, since no later backup could hold them.
- **Checking a copy.** Every copy carries the MD5 of its original in its metadata (`kite-md5`) as a note, as far as the store of the original tells one: R2 for an object put in one piece, S3 stores in the ETag, the file bucket of the Node runtime for files written since this was added. An upload in parts and an object encrypted with SSE-KMS or SSE-C have none, and then nothing is stored; no file is read for it. A copy that is met again (after a killed step, a Retry, a list that was made again) counts only by its content (`judgeCopy`, `src/lib/backups/objects-check.ts`): it is compared with the original, by the checksums of both stores when they tell them, else by reading both once. An ETag or a noted `kite-md5` that does not match is a reason to look, never proof that a copy is damaged. The same bytes count. When the bytes differ, a copy that still matches its own checksum counts too: the original changed since, the backup keeps the file as it was and its row says how many (`changed`); so does such a copy when the original cannot be read. A copy is written over only when its bytes prove it is the bad one: it contradicts its own noted checksum while the original matches that checksum, or Kite refused this very copy of this very original for having other bytes (see below), or its size is not the one the list of the backup gives the file while the original still has that size (`oddSizes` in the cursor keeps those sizes while a damaged list is made again). In every other case nobody can tell which of the two is right, also when the storage of the original proves the original's own bytes, since the copy can be the older, right version. The copy then stays and is not checked. That goes for the first copy of a new backup too: when Kite is stopped right after it wrote a file and before it saved its position, the step runs again and finds the copy. One without a checksum (its original's store tells none, or the Backups store drops metadata) that differs from its original by then may be damaged, or the last good copy of a mail that changed since, so it stays and is not checked; one with a checksum is made again as soon as the original matches that checksum.
- **Not checked.** A copy without a checksum that cannot be compared, or that differs from its original, stays in the backup, is restored, and is marked `unchecked`. A backup with such copies is never called complete but not known; the row says how many, the tries after 5 and 15 minutes and **Retry copying** compare them as soon as the original can be read. A restore puts such copies back and says how many it put back without a check, that Kite could not compare them with the original and they may not be right, and that a new backup can give a copy Kite can check. It does not where the store of the originals answers ETags that look like an MD5 and are none: each copy then carries a checksum that is not that of its bytes, in a new backup too, so every restored file is counted as without a check. Kite does not note the MD5 of the bytes it sent instead: the note travels ahead of the bytes, and it would make a mail that was already damaged in its store, or read wrong, look proven. When Mail is lost for good each Retry ends after those two tries. A copy that differs from its original stays not checked however often it is tried; making a new backup ends it.
- **Refused copies.** Kite hashes the bytes it sends. When the checksum or ETag of the original does not match them, it reads the original again, since it may have been read wrong; when that of the new copy does not match, it reads the copy back. The same bytes are a good copy: stores with SSE-KMS or SSE-C answer ETags that say nothing about the content, so such a store can be used for backups with mail files, at the cost of reading each file one or two more times. Other bytes, on either side and read to their end, are refused: the file counts as failed and its copy is removed from the backup's folder. When the copy or the original could not be read (an error, a lost connection, no byte for 30 seconds) the copy stays, is not written over either, the file counts as failed for now and the next try compares again; a store that hangs is waited for once per file. When both were read and differed, Kite also notes which copy of which original it was (`refusedFrom`, by the ETag of each and the size of the original): while both are still there unchanged, that copy is the bad one and is made again. Any other refused copy without a checksum that differs from the original at that next try is not written over and the file stays failed: a new backup has it. That file, and one whose removal is not certain, is remembered (`refused` in `backups.objects_cursor`, at most 200 by name; past that it trusts no copy its list does not name), so what lies there is neither counted nor restored until it was compared or matches its checksum; its size says nothing. In a backup from before this was remembered, a copy in the folder of a file its list calls failed is restored only when it matches its checksum. A restore checks what it writes the same way: mail that does not hold what was sent, or was read wrong from the backup, is not left in place, but a copy that only cannot be shown to be right is put back and counted as restored without a check. A copy larger than 64 MiB is written in parts and is not read back or compared with the bytes sent when it is copied; it carries the source's checksum note only when the source store gave one, and without that note it can only be checked while the original is there.
- **Copies no list names.** When the list of a backup was damaged and is made again, copies of mail that was deleted since are named nowhere. Kite then lists the backup's own folder (`searchStep`, `src/lib/backups/objects-search.ts`), leaves out what the database or a readable part names, and checks what is left. A copy that matches its checksum or its original is used again; one that cannot be checked is not used, is named in the list (`kept`), counts as failed and is checked again at every Retry. The same goes for a refused copy whose original is gone since: it is not said to be gone while the copy is there. The row says how many were found and what became of them. The search removes nothing: a list that was damaged cannot show that no restore needs a copy, and the folder goes with its backup. An empty page of the folder that says there is more is not its end. When a part of the list or the folder cannot be read (or 20 such pages follow each other), it waits 5 minutes, three times at most, and then ends and says that it did not finish. Such a backup is not known, never complete, also when mail that arrived since makes up for the number of files, and **Retry copying** goes on with it; the same holds for a list whose repair stopped halfway. A backup whose list is in order is never searched. A restore that meets a damaged part counts its files as failed, so **Retry copying** is there afterwards.
- **What this cannot tell.** An older release that writes a part of the list again leaves out `unchecked`, `changed` and `kept`; the backup then looks as it did before these existed. Copies made before the checksum, or from a store that tells none or drops metadata, can only be checked while the original is there. A wrong copy that an old, finished list calls copied is not noticed until something looks at it again. Copies moved to a store that Backups no longer reads are not found. A copy that failed before its list could be written, of mail that was deleted before the Retry, stays unnamed.
- **What counts as complete.** A backup is complete when its database export finished and, for a full backup, its copy finished without failed objects. One with copies that could not be checked, or whose damaged list was not made again to its end, is not known. A backup of the database alone is complete as what it is. Copies made before Kite told missing and out of reach apart, and copies an older release worked on in between (after a rollback, or beside the new one during a deploy), carry no mark: one that missed nothing is complete, one with missing files is treated as not known, never as complete. **Retry copying** on such a backup asks for its missing files again and settles it.
- **Retry.** The retry button on a backup whose copy failed, finished with files it could not copy, or is not known to be complete (`POST /api/backups/[id]/objects/retry`), copies again: a failed copy resumes where it stopped, a finished one tries only the files its manifest is short of (when a part of the manifest is damaged, or names fewer files than were copied, the list is made again from the database once: files already in the backup are not copied again, mail that arrived since is added, and what the readable parts say of mail deleted since is kept; without any usable manifest it starts over from the database; an entry that names no file is dropped; files that no list names any more are looked for in the backup's folder (**Copies no list names**), and what is not found counts as failed, unless mail that arrived since makes up for their number); a copy that failed before it started gets the folder it would have had. It is refused while the database is being restored, as is **Restore mail files**, because that restore writes the row of its backup back.
- **Settings in a restored database.** A restore replaces `backup_settings` with the backup's row. A backup taken before migration 0081 has no `include_objects`, so restoring it turns **Include mail files** off; turn it on again afterwards.
- **Size.** Every full backup holds its own copy; nothing is shared between backups, so daily backups kept 14 days hold about 14 copies, and the setting says so with the total. The page estimates the size per backup only when asked (**Estimate the size**) or while the switch is on (`GET /api/backups/objects`), from counts, the attachment sizes and the bodies of the latest 500 messages as a sample: the raw mail as its bodies plus the attachments base64-encoded plus 2 KB of headers per message, plus the attachments and offloaded bodies themselves. A finished full backup shows what it actually copied.
- **Restore.** **Restore mail files** on a full backup (`POST /api/backups/[id]/objects`, 409 while its files are being copied or restored) copies every object of its manifest back to its own key, but only where nothing exists under that key now, so it never overwrites live mail; it runs on the queue (`backup.objects.restore`, one manifest part per message, with the same steps and lease) and the row shows **Restoring mail files** until it is done. A copy is put back unless its size differs from the one the list names or it is a refused copy, and then too when its own checksum shows that it is right. The row and **Show missing files** say when a copy was refused for its size (`wrongSize`, counted among those that failed) and to restore the mail files of another backup. The bytes are hashed while they are sent back, without reading the copy again, and compared with the checksum the copy carries, else with the one the Backups store tells. When they differ, or the list says the copy was not checked and it carries no checksum, the file is still put back and counted as restored without a check; the row then says that those files may not be right and that a new backup can give a copy Kite can check. A file over 64 MiB is sent in parts and not hashed; it counts as without a check only when those two checksums differ and reading it does not settle it. The result (restored, how many of those without a check, already there, failed and how many of those for the size of their copy, not restored because a storage was out of reach, and in neither the backup nor storage) is kept in `backups.objects_restore` and shown on the row, in red when anything failed or was out of reach, or the restore was interrupted. A restore from a backup that misses files says so before it starts, with how many, why and some of their names; so does a restore of its database. **During an outage** nothing is written while the store Mail is routed to is out of reach, neither over the originals nor as a second copy in another store (synced mail of connected accounts is always in the default store, so it does not wait for Mail's): the restore waits up to 15 minutes, then ends and says how many files it did not reach. Restore again once the storage is back; files that are there are left alone. When a store is lost for good, choose another store for Mail in **Admin → Storage** first: a restore then puts every file of the backup there. To recover a backup as a whole, restore the database first and then its mail files: restoring a full backup from its row writes its `objects_*` columns back with it, so it still lists its files and **Restore mail files** afterwards. A backup whose files are being copied or restored at that moment cannot be restored (409) until that finishes. A store that answers with errors is not passed over: a file that could still be in it counts as failed and is not written. A file the list says was not copied is looked for in the backup as well, since a copy that could not write its list any more may have it (never a refused one). Manifest entries that are not a relative key of a mail file (an empty, `.` or `..` segment, a leading `/`, another kind of file) are skipped and counted as failed. A new kind of mail file has to be known to the copy, this check and the restore alike; `tests/backup-mail-keys.test.mjs` fails until it is.
- **Deleting.** Deleting a full backup, by hand or by retention, queues the removal of its copies (`backup.objects.delete`, 1,000 objects per store per message) from every store the Backups class may hold them in: the active one, the previous one while a move is pending, and the default. A backup whose files are still being copied or restored is neither deleted nor expired. While the Backups store is out of reach nothing is deleted: a delete by hand answers 503, retention waits for its next run, and a removal already queued tries again every hour for a week. After a week it is given up: Kite logs `backup.objects_delete_given_up` with the folder as `prefix` (`backups/objects/<date>-<backup id>/`), and the copies in it stay although no backup names them any more. Once the storage is back, delete that folder yourself with the tools of your storage provider; without the log, it is any folder under `backups/objects/` whose backup id is not on the Backups page or in the `backups` table.
- **Orphaned copies.** Restoring a database replaces the `backups` table, so full backups newer than the restored data lose their rows while their files, like their database backup files, stay in storage. Retention never sees them; remove the `backups/objects/<date>-<id>/` folders of backups no longer listed by hand from the bucket. Copies left on a store the Backups class no longer reads (after a move finished) are orphaned the same way.

### Retention for new installs

A new install (migration 0081 applied while it has no account yet, which setup and the Node runtime always do) starts with daily automatic backups that are deleted after 14 days. Existing installs keep their settings. **Delete old backups automatically** is shown on the Backups page even while automatic backups are off, since it also removes manual and safety backups.

Age alone never removes the last good backup (`planRetention`, `src/lib/backups/retention-utils.ts`). Past the limit Kite still keeps, and marks on the page with the reason:

1. the newest backup whose database export finished;
2. the newest complete full backup, for as long as **Include mail files** is on, and for 30 days past the limit once it is off;
3. the newest full backup that is not known to be complete (made before Kite could tell), while no complete one is newer, for 30 days past the limit: time enough for a newer backup to be complete or for **Retry copying** to settle it, without keeping it for good on a guess.

These are at most three backups on top of the ones within the limit, and usually one, however long an outage lasts: incomplete and failed backups go by age as before. Once a newer backup is complete, the one it replaces goes at the next run.

### Backups and restore

- **Backup health.** Admin → Overview shows the primary admin the latest successful backup (any kind, including the automatic ones before a restore or a database update) with its size and how long it took, whether automatic backups are on and how long they are kept, and a red warning with the error when the latest finished run failed (`GET /api/backups/health`, `getBackupHealth` in `src/lib/backups/service.ts`). A later successful run clears the warning. When the latest backup misses mail files it warns that the backup is incomplete, with how many files and why. Like the Backups page, the check first marks runs interrupted for over 30 minutes as failed. The operational alert "Failed backups" still covers the hour after a failure (see [Operational alerts](#operational-alerts)). The card also shows the latest restore while it runs and for a day after it ends; a restore that could not be rolled back stays there, with a **Restore previous data** button (`POST /api/backups/restore/recover`), until it is resolved.
- **Restoring.** A restore never needs the whole backup in memory. It reads the file by byte range in 2 MiB pages (`BACKUP_PAGE_SIZE`, `src/lib/backups/backup-reader-utils.ts`) twice: the first pass checks every row as it would be inserted (a column the table has, at most 100 of them, no object or array values) and records where each table's rows are, without writing anything; the second empties the tables and inserts each table's rows, parents first, in multi-row statements of at most 100 bound parameters, sent to D1 in batches of at most 500 statements or 4 MB (`RestoreBatchWriter`). Each batch is one transaction. The DELETEs go first in batches of their own, and the kept backup rows get theirs. When any batch fails, the database is restored from the safety backup taken just before, read back by range in the same way and with the same storage tables left alone: even a batch that answered with an error may have been committed. Only a failure before the first batch was sent (the file can no longer be read, say) changes nothing. When the Backups store goes out of reach after that, the restore (or its rollback) waits a minute at a time instead of rolling back from a file it cannot read either: the restore for half an hour at most, and then the rollback for half an hour of its own, so an outage that lasts ends the restore after about an hour, as one that needs recovery. The rollback does not share the first half hour because giving it up leaves the database half restored. Pre-0019 backups fill messages from their `message_bodies` rows with updates after the messages are in, so those rows are streamed too.
- **A restore is a queued job.** Both restore routes only store the request and answer 202; the restore runs on the `kite-outbound` queue (`backup.restore` messages, `src/lib/backups/restore-job.ts`), so closing the tab, a deploy or a restart does not cut it off. Its state lives in the `system/backup-restore.json` object on the default store, outside every table a restore replaces: the step, a lease held by the invocation working on it, the validated plan, the safety backup and a checkpoint written before every batch. Each invocation writes for about 20 seconds (`RESTORE_CHUNK_MS`) and queues the next message, so no invocation comes near the CPU limit however large the backup. An invocation that dies anyway leaves its lease behind; once the lease runs out (2 minutes while writing, 15 while validating or taking the snapshot) the redelivered message or the five-minute cron (`runRestoreMaintenance`) continues from the checkpoint. Whether the interrupted batch landed is decided by its last row: looked up by its primary key and compared by a digest of every column it inserted, which only counts once the DELETEs are in, so a live row can never pass for a restored one. A row someone else wrote under that key in the meantime does not match, the batch runs again and fails on the key, and the restore rolls back. DELETEs and kept rows may run twice, so a batch of them simply runs again. After three interruptions in a row a restore rolls back, and a rollback interrupted three times stops and asks for the safety backup to be restored from the admin overview; so does a job without progress for an hour. **Restore previous data** starts a recovery: a restore of that safety backup that takes no snapshot of its own and never rolls back. Until a recovery completes, the admin overview keeps offering it (a failed recovery names the same safety backup again) and no other restore can start (409). The safety backup is listed in the history as soon as it is taken and is written back right after the `backups` table during the restore and the rollback. Only one restore runs at a time (409 otherwise); the state object is created and updated with conditional writes, which the self-hosted file bucket honours too. Database migrations wait while a restore or recovery runs: the automatic ones (`AUTO_APPLY_MIGRATIONS`) are skipped and tried again at the next check, and **Apply** answers 409. Each plan records the applied migrations; a restore that finds them changed starts over if it had not written anything yet and rolls back otherwise. The state also records its format version (`RESTORE_JOB_VERSION`), and a deploy that changes it restarts or rolls back a running restore the same way. Mail that arrives while a restore runs is written into the database being replaced: it is lost if the restore rolls back or replaced by the restore's own rows, so restore when little mail arrives and check the inbound log afterwards. The Backups page follows the job through `GET /api/backups/health` and asks to sign in again once it is done, since the restored sessions replace the current ones. CPU: every writing invocation stops after about 20 seconds, but validating the file, taking the safety snapshot and planning a rollback each run in one invocation, within the Worker's CPU limit (30 seconds by default; `limits.cpu_ms` in `wrangler.jsonc` raises it on paid plans). A backup too large to check in one invocation fails after three attempts without changing anything; raise the limit or restore on Node/Docker, which has none.
- **Restore from the history.** The restore button on a completed backup in [Admin → Backups](/backups) (`POST /api/backups/[id]/restore`) reads the stored file directly, so a backup of any size can be restored without downloading it, and keeps that backup listed afterwards. **Restore from backup** uploads a file instead: the page sends it as the raw request body, which is streamed to `backups/uploads/` in the Backups store and deleted when the job ends (the five-minute cron removes uploads older than a day that a cut-off request left behind). Its size is limited by the platform's request body limit (100 MB on Workers Free and Pro, 200 MB on Business, 500 MB on Enterprise) and to 1 GiB on Node/Docker (`NODE_BACKUP_UPLOAD_MAX_BYTES`, 413 above it); restore anything larger from the history instead, after copying it into the Backups store if it is not there.

### Remote image proxy

Once remote images are allowed for a message, the reader loads them through `GET /api/remote-images` (see [Privacy](privacy.md)), on Workers and on Node/Docker. On Node every hop, the first URL and each redirect, is resolved first and refused when the name points at a private, loopback or reserved address. It needs no configuration. The optional `REMOTE_IMAGE_RATE_LIMIT` rate limit binding (600 requests per minute per user, in `wrangler.jsonc.example`) caps it on Workers, without the binding the proxy is not rate limited; the self-hosted server applies the same limit in memory. Refusals answer JSON with a status: 400 for an unsafe URL or redirect, 404 when the message does not show the image or the user cannot read it, 413 for an image over 5 MiB, 415 for anything but PNG, JPEG, GIF, WebP or AVIF, 429 over the rate limit, and 502 or 504 when the image host fails or takes over 10 seconds.

#### REMOTE_IMAGES_ALLOW_LOOPBACK (dev and test only)

`REMOTE_IMAGES_ALLOW_LOOPBACK=1` lets the remote image proxy (`GET /api/remote-images`) fetch `http` or `https` on `127.0.0.1` at any port other than the app's own, so `e2e/42-remote-images.spec.ts` can serve images from a local server. `localhost`, other loopback and private addresses stay blocked. Like `ALERT_WEBHOOK_ALLOW_INSECURE` it is ignored whenever `NODE_ENV` is `production` and `vite.config.ts` passes it to the Worker only for `vite dev`. Never set it on a deployment.

### One-click unsubscribe

**Unsubscribe** on a mailing-list message that offers signed RFC 8058 one-click (see [Mailing lists](mailing-lists.md)) makes the server send one `POST` with the body `List-Unsubscribe=One-Click` to the bracketed `https` link in the message's own `List-Unsubscribe` header (`POST /api/messages/[messageId]/unsubscribe`, `src/lib/email/one-click-unsubscribe.ts`). The headers are read whole (up to 1 MiB, `completeRawHeaderValues`) and one-click is refused when that is uncertain. The URL goes through `parsePublicHttpUrl` (`src/lib/security/outbound-url.ts`), the literal guard webhooks use. On Node the request goes through `env.PINNED_POST` (`server/runtime/pinned-post.ts`), which resolves the name, refuses it when any address is private and connects only to the addresses it checked (DNS pinning, like `TCP_CONNECT` for IMAP); Workers cannot reach private networks. Redirects are never followed and the request gives up after 10 seconds, the DNS lookup included. It needs no configuration and no rate-limit binding: each request first claims a `pending` audit row (`message.unsubscribe_one_click`, `src/lib/email/one-click-attempts.ts`, decision in `one-click-attempts-utils.ts`). It is refused when an earlier request by the same user for the same message is still pending or reached the sender within ten minutes (of parallel requests the row inserted first wins, by `rowid`), or when it would be the eleventh request that went out in a minute. Failed requests (timeout, network, redirect, error status) do not hold the message, so a retry goes out, and refused requests count against nothing. When the row cannot be written or read the request is refused (fails closed). The row's metadata holds the outcome and the sender's status, never the link. `GET /api/activity` and `GET /api/audit-logs` list these rows (Admin → Activity, "One-click unsubscribe"), and the daily pruning deletes them after 30 days (`unsubscribeAuditDays`). One-click needs the stored `dkim_passed` spam signal, so it is unavailable with spam protection off, when the analysis failed, and for mail without trusted authentication results (Resend, imported mail). Answers: 200 when the sender returned a 2xx, 403 without full access to the mailbox, 404 when the user cannot read the message, 409 (`ONE_CLICK_UNAVAILABLE`) when the message offers no verified one-click or is in Spam, Trash or the Screener, 429 (`RATE_LIMITED`, or `ALREADY_REQUESTED` within the ten minutes, with the link the reader can open) and 502 (`UNSUBSCRIBE_FAILED`) when the sender failed; 409 and 502 carry the link the reader can open instead. The log records `unsubscribe.one_click` and `unsubscribe.one_click_failed` with the message id, the link's host and the reason, never its path or query.

#### UNSUBSCRIBE_ALLOW_LOOPBACK (dev and test only)

`UNSUBSCRIBE_ALLOW_LOOPBACK=1` lets the one-click unsubscribe request go to `http` or `https` on `127.0.0.1` at any port, so `e2e/108-mailing-list-notice.spec.ts` can receive it on a local server. `localhost`, other loopback and private addresses stay blocked. It is ignored whenever `NODE_ENV` is `production` and `vite.config.ts` passes it to the Worker only for `vite dev`. Never set it on a deployment.

### Usage statistics

On by default, and never before the owner was told: a new install records the setup page's switch when the first account is created, and an install without a decision (an upgrade) sends nothing until the first nightly (02:00 UTC) report at least an hour after the primary admin first saw its notice (the date the notice named; the notice is drawn on the Admin pages only, so an owner who never opens Admin is never told and nothing is sent; a date announced under the earlier 14-day rule, with no decision yet, moves once to the first 02:00 UTC run at least an hour after the new version runs, logged as `telemetry.start_day_moved_earlier`, and never later; a hidden notice comes back in the same step, and nothing moves under `KITE_TELEMETRY=0` or without a usable collector); an explicit off is final. While statistics are on, the 02:00 UTC cron (both runtimes; `worker.ts` and `server/runtime/scheduler.ts`) posts one pseudonymous heartbeat a day, with counts as ranges (`src/lib/telemetry/heartbeat.ts`); [Privacy](privacy.md#usage-statistics) lists every field. The run that finds the start date reached logs `telemetry.start_day_reached`. It logs `telemetry.heartbeat_sent`, or `telemetry.heartbeat_failed` with `outcome` `rejected` (the collector answered with an error) or `failed` (no answer within 5 seconds, a network error or a database error). Neither carries a response, an error message or a payload value, and a failed heartbeat is not retried until the next day. Turning statistics off asks the collector to erase the install's reports (`src/lib/telemetry/erase.ts`) and logs `telemetry.erase_sent`, or `telemetry.erase_failed` with `outcome` `rejected`, `failed` or `no_endpoint`; the opt-out stands either way and the card shows the id for a request to privacy@midego.net. `KITE_TELEMETRY=0` turns statistics off for the deployment (no notice, nothing sent; the owner can still turn them off), and `KITE_TELEMETRY_URL` points them at another https collector; an empty `KITE_TELEMETRY_URL` sends nothing. Heartbeats go to `https://kite-telemetry.midego.net/v1/heartbeat`, the collector the Kite project runs on Cloudflare: a separate Worker in `deploy/telemetry-collector/` (see [its README](../deploy/telemetry-collector/README.md)). A `.invalid` host in `KITE_TELEMETRY_URL` turns sending off like an empty value; the e2e server uses `https://127.0.0.1:9/v1/heartbeat`, where nothing listens, so the notice can be tested.

### EXTERNAL_OAUTH_TEST_ORIGIN (dev and test only)

`EXTERNAL_OAUTH_TEST_ORIGIN=http://127.0.0.1:<port>` (or `http://localhost:<port>`) sends Microsoft sign-in for connected accounts (the authorize page and the token endpoint, with their paths) to that origin instead of `login.microsoftonline.com`, and Google sign-in to `/google/o/oauth2/v2/auth` and `/google/token` on it instead of `accounts.google.com` and `oauth2.googleapis.com`, so the Playwright suite runs **Sign in with Microsoft** and **Sign in with Google** against `tests/support/fake-microsoft-oauth.mjs` and `tests/support/fake-google-oauth.mjs`. While it is in effect the start request may also name loopback IMAP and SMTP servers for the account (the fakes) instead of the provider's. Any other value is ignored, it is ignored whenever `NODE_ENV` is `production`, and `vite.config.ts` passes it to the Worker only for `vite dev`. Never set it on a deployment.

### ABUSE_CH_TEST_ORIGIN (dev and test only)

`ABUSE_CH_TEST_ORIGIN=http://127.0.0.1:<port>` (or `http://localhost:<port>`) sends every URLhaus and ThreatFox request, with its path, to that origin instead of abuse.ch, so the Playwright suite can save and test a key against `e2e/support/fake-abuse-ch.ts` without outside network access. Any other value is ignored. Like `ALERT_WEBHOOK_ALLOW_INSECURE` it is ignored whenever `NODE_ENV` is `production` and `vite.config.ts` passes it to the Worker only for `vite dev`. Never set it on a deployment.

## Triage and backlog

Use the bug/task forms and assign a human owner. The task form records P0–P3;
P0 means immediate incident, P1 blocks release, P2 normal, P3 optional. A bug
uses the existing `bug` label. Area is captured in the form rather than assuming
custom labels exist. Review unresolved tasks weekly: confirm owner, next action,
acceptance criteria and blocker, and close obsolete work with a reason. This is
a process; it does not configure a GitHub label taxonomy automatically.

A PR should describe the resulting behavior and actual validation results.
CODEOWNERS routes review but does not enforce it. Before enabling a required
check, verify its exact job name from a successful run. The operator must enable
branch protection/review requirements, dependency security alerts and private
vulnerability reporting separately. No automatic merges are introduced here.
`.github/workflows/pr-report.yml` posts an advisory PR report: its `report` job
runs pull request code with a read-only token, and a separate `comment` job
holds `pull-requests: write`, never checks out PR code, skips forks and
upserts one comment (see [quality checks](quality.md#pr-report)).

### Drive files

Drive (`src/lib/drive/`) keeps file contents under `drive/<itemId>` in the store routed for Drive under **Admin → Storage**, independently of the Mail store used for attachments. Each file row records its store, and metadata lives in the `drive_*` tables (migration 0064). Database backups include the metadata (the `drive` table group, which a configured backup can leave out) but not the contents: identify and back up every bucket holding Drive objects, including stores still named by file rows and old stores retained during migration. Include the default R2 bucket or, on Node, the data directory's `blobs` folder whenever it holds Drive files. Restoring a database backup without the objects leaves rows whose content answers 404. The daily 02:00 UTC module task `purgeDrive` deletes trashed items older than the retention set under Admin → Drive (default 30 days) and aborts uploads nobody finished within three days; it skips while Drive is off for the install. Linked WebDAV folders (`drive_mounts`, migration 0107, `src/lib/drive/mounts.ts`) keep only the address, username and sealed app password; backups export them without the password, and restored rows wait for their owner to enter it again. `drive_mount_uploads` holds one lease per upload in progress (at most 20 per user, each expiring a minute after its upload deadline) and is internal to backups. Link and edit checks share the `LOGIN_RATE_LIMIT` binding under the key `drive-mount-check:<userId>`. Linking, editing and unlinking write `drive.mount_linked`, `drive.mount_updated` and `drive.mount_unlinked` audit rows, and a failed server request logs `drive.mount_request_failed` with its kind and status, never the address or credentials. Public link visits are limited by the `DRIVE_LINK_RATE_LIMIT` binding (namespace `1005`, previews `1105`, 60 requests per minute per IP), and password attempts by `LOGIN_RATE_LIMIT` keyed by IP and link.

### Object storage

`src/lib/storage/` decides where each object lives. With no store configured nothing changes, except one cached read of the storage tables (migration 0065) per isolate every 30 seconds. With stores, each class (Mail, Drive, Backups) writes to its routed store, reads fall back from the active store to the previous one (while a migration is pending) and then the default, and routed deletes reach the active, previous and default stores.

- **Logs.** `storage.store_blocked` means a saved endpoint now resolves to a private address, or its name does not resolve, and the store is skipped (looked up again after 5 seconds when the name did not resolve); a file that may be in it is then reported as out of reach, not as lost ([Files that are no longer stored](api.md#files-that-are-no-longer-stored)); `storage.config_stale` and `storage.config_unavailable` mean the config read failed and the last known config (or the default store) was used. Presigned URLs and credentials are never logged.
- **Migrations.** Each batch is a `storage.migrate` message on `kite-outbound`. A job leases its cursor, so a duplicate delivery does nothing; a batch that fails is retried and the job stops as failed after five failures in a row (Retry on the Storage page restarts it). The five-minute cron restarts stalled jobs and finishes completed ones after seven days, keeping the old copies.
- **Test connection.** `POST /api/admin/storage/test` (primary admin, same-origin, like saving) runs the save checks on the form as sent and saves nothing. On an edit, `storeId` with a blank key pair uses the saved keys only when endpoint, scheme, region, bucket, addressing and provider are unchanged; otherwise it answers 400 with `field: "secretAccessKey"` before any request (Edit store's save follows the same rule). Each attempt is first written as a `storage.store_tested` audit row and then counted: past five per admin in a minute it answers 429, and when the row cannot be written or counted it answers 503 and logs `storage.test_limit_unavailable` (no binding involved, so it fails closed). The outcome is logged as `storage.store_tested` (store id, provider, bucket, ok, cors). Check requests never follow a redirect (a 3xx fails the step) and each has a 15-second deadline; the probe object under `healthcheck/` is deleted again even when a step fails or times out (only a key that may not delete leaves it, and the report says so). A 400 about a key names the field (`field: "accessKeyId"` or `"secretAccessKey"`) and never echoes the value.
- **Automatic R2 setup.** `src/lib/storage/auto-setup.ts` (Cloudflare calls in `cloudflare-r2.ts`) runs from registration (`setUpDirectUploadsAtInstall`, never failing registration), **Set up automatically** (`POST /api/admin/storage/cloudflare/direct-uploads`) and **Connect R2 in one click** (`POST /api/admin/storage/cloudflare/buckets`); `GET /api/admin/storage/cloudflare` lists the account's buckets for the pickers. The POST routes have the save route's authorization and share the attempt limit (five a minute per admin, one `storage.auto_setup` audit row per attempt with its outcome, `rate_limited` past the limit, refused when the limit cannot be checked). Each run has a budget (45 seconds at registration, 60 from the Storage page): a step only starts while time is left (the token only with at least five seconds), every Cloudflare call and every check request is capped by what is left (past the deadline the remaining checks are skipped), the key wait stops early, and five seconds are kept for the cleanup, so all of it, cleanup included, ends inside the request and nothing is left for after the response. The steps: account (`CF_ACCOUNT_ID`, else `GET /zones/{id}` for a zone Kite manages, else `GET /accounts`), a refusal (`already_connected`) when any R2 store already uses the bucket on the same endpoint host (and, for direct uploads, while they already have keys), so no second token is made, bucket (list or create, `cf-r2-jurisdiction` header), an account-owned token with only **Workers R2 Storage Bucket Item Write** on `com.cloudflare.edge.r2.bucket.<account>_<jurisdiction>_<bucket>`, the bucket CORS rule through the R2 API (read first, Kite's rule `kite-direct-uploads` added or replaced and every other rule kept, since the PUT replaces the whole policy; a later failure puts the earlier policy back, or deletes it when there was none), waiting for the new keys within the budget, a probe through the `BUCKET` binding read back with the new keys (direct uploads only), then `createStore`. A failure or timeout after the token exists deletes the token again; each attempt's token is named "Kite direct uploads: <bucket> (<jurisdiction>, <attempt tag>)", the tag being eight characters of the attempt's audit row id, and only when the create request was actually sent but got no answer in time is the token with exactly that name looked up (paging through up to 500 tokens) and deleted, so no other attempt's, jurisdiction's or install's token can be touched; and a token Cloudflare reports without its value is deleted at once. An audit or note write that fails after the store was saved is logged (`storage.auto_setup_record_failed`) and does not fail the answer. The bucket picker (`GET /api/admin/storage/cloudflare`) uses the `LOGIN_RATE_LIMIT` binding under `storage-r2-buckets:<user id>` and logs `storage.r2_listing_limiter_unavailable` when the limiter errors. The token value, its SHA-256 (the S3 secret) and the token id are never returned or logged; the secret is only stored sealed like a manual entry. The outcome of the direct-uploads setup and the dismissed reminder are kept in the one-row `storage_state` table (migration 0085; a table of its own so `app_settings` writes keep working before the migration, and internal to backups), which the storage overview turns into `directUploadsReminder` (the Storage page's notice and the Admin overview's `direct-uploads` attention item, both reading the `admin-storage` query); before the migration the reminder shows without a reason and **Dismiss** answers 409 `MIGRATION_PENDING`. Logs: `storage.auto_setup`, `storage.auto_setup_limit_unavailable`, `storage.direct_uploads_install_failed`.
- **Redirects.** Every request to a store (saved stores at runtime too, through `src/lib/aws/client.ts`) and every Cloudflare R2 API call uses `redirect: "manual"`: a 3xx fails instead of being followed, so a store behind a redirecting proxy must be saved with its final endpoint.
- **`CLOUDFLARE_API_TEST_ORIGIN` and `R2_S3_TEST_ENDPOINT` (dev and test only).** Loopback http stand-ins for the Cloudflare API and the R2 S3 endpoint, which the e2e suite's fakes answer; ignored when `NODE_ENV` is `production`.
- **Audit log.** `storage.auto_setup`, `storage.store_tested` (one per Test connection attempt: store id, provider, endpoint, bucket; never a key), `storage.store_created`, `storage.store_updated`, `storage.store_deleted`, `storage.route_switched`, `storage.migration_started`, `storage.migration_cancelled`, `storage.migration_purged`, `storage.cold_rule_saved`, `storage.leftovers_deleted` and `storage.leftover_cleanup_updated`.
- **Backups.** `storage_stores` and `storage_routes` are in the `system` group (credentials stay sealed); `storage_migrations` is internal. A restore leaves a live storage config alone: when the target already has stores or routes, both tables keep their current rows. Object contents are never in the database backup itself; [full backups](#full-backups) copy the mail objects next to it, and everything else (Drive files) needs a backup of each bucket. Moving the Backups class to another store does not move the copies full backups made: take a new full backup after the switch.
- **`STORAGE_ALLOW_INSECURE_ENDPOINT` (dev and test only).** Allows `http` and loopback endpoints, as the e2e suite's fake S3 needs. Without the flag, or when `NODE_ENV` is `production`, the header does nothing.

### Cold storage

`src/lib/storage/cold.ts` (ROADMAP Milestone 7 item 3, `docs/specs/drive-storage.md` §10) runs one age rule per
routable class (mail, Drive, backups), saved under **Admin → Storage → Cold storage**: objects older than
`afterDays` and at least `minBytes` move to the rule's `target`, either `r2-ia` (a same-store rewrite to R2
Infrequent Access, only where the active store reports that capability) or another configured store (a copy,
verified by HEAD, then the source is deleted). The daily 02:00 UTC cron (`runColdStorageSweep`) starts a fresh
sweep for every enabled rule whose previous one has finished; batches ride `OUTBOUND_QUEUE` as `storage.cold`
messages and the five-minute cron (`runStorageColdMaintenance`) resends one whose lease expired without a later
batch arriving, the same claim-and-batch pattern `storage_migrations` uses. Mail and backups record where a
moved object now lives in `object_locations`, which the storage router (`src/lib/storage/router.ts`) consults
once the normal read chain misses, so opening a cold message or file needs no extra step. Drive files record
their own `store_id` and `storage_class` on `drive_items`, since that row is already the source of truth for
where a file lives, but a cold move writes the same `object_locations` row too (key `drive/<id>`, same as mail
and backups): a restore can roll `drive_items.store_id` back to a store a later sweep already moved the file
off, and the Drive read path (`streamDriveFile`, `presignedDownload`) falls back to `object_locations` and
repairs the row the first time that happens. Changing a rule's target after a sweep still finds an object
through `object_locations` even when the new target is not the class's active route. A store a rule still
targets, or that `object_locations` still names, cannot be deleted (`deleteStore` in `src/lib/storage/stores.ts`)
until the rule points elsewhere or the objects are moved again; a sweep already running when a store is deleted
(it keeps the rule as it was when it started, so a rule changed since would not otherwise show it) blocks the
delete too.

**The orphan sweep.** A cold-moved copy can lose its only pointer without the bytes being gone: a message
deleted mid-sweep, a delete that could not reach its store last time, two deliveries of the same move racing to
different targets (the loser's copy has nothing naming it once the winner's `recordObjectLocation` overwrites
the row, which marks it as part of the same write rather than a separate read-then-write so two truly
simultaneous movers cannot both miss it), or a migration that finds the object reachable the normal way again
and drops the now-stale cold location (`src/lib/storage/migration.ts`). A move that deletes its own old copy
itself (the normal case, `moveColdObject`/`moveColdDriveObject`) clears the mark `recordObjectLocation` made for
it the moment that delete succeeds (round-5 review, `B1`): the mark exists only in case that delete fails, not
as a permanent record, so a store a rule simply stopped targeting is never kept around by a leftover that was
never actually left over.

Every copy a move could not clean up itself is recorded in `storage_cold_jobs`'s sibling table
`storage_cold_orphans` as a leftover candidate. A move that records a key onto a store that still carries a stale
candidate for it clears that candidate in the same statement (round-6 review, `M1`): a copy that is the recorded
location is by definition not a leftover. The five-minute scan (below) only marks; deleting a candidate is the
**leftover cleanup**'s job alone.

**The leftover cleanup** (`src/lib/storage/cold-leftovers.ts`, migration `0108`) replaces the deleter rounds 4 to
9 of the cold storage review removed (it lost the last copy of a live message for a key with no row, `B6`). It
runs two ways, both doing one bounded pass with the same checks (`purgeLeftovers`):

- **Delete leftovers**, by hand: Admin → Storage, per store (the default store and environment stores included)
  or for every store at once from the **Leftover copies** card. `POST /api/admin/storage/leftovers` with
  `{ storeId? }`, primary admin only, same-origin, up to 50 copies per request (the answer says how many are
  still tracked, so a second click continues), audited as `storage.leftovers_deleted` with what it deleted and
  why it kept the rest. When leftovers are all that stops `deleteStore`, it answers 409 with
  `code: "LEFTOVERS_ONLY"` and `leftoverCount`, and the store row offers **Delete leftovers**.
- **Automatically**, off by default: the **Delete leftovers automatically** checkbox (`PUT
  /api/admin/storage/leftovers` with `{ automatic, graceDays }`, audited as `storage.leftover_cleanup_updated`)
  lets the five-minute maintenance settle up to 25 copies per run, audited (with no actor) only when it deleted
  something. Settings and the last run live in `storage_state.leftover_cleanup` (JSON), which is internal.

A candidate is looked at only once it has been one for the **grace period** (`graceDays`, 7 by default, 1 to 365,
counted from `first_orphaned_at`, which a deferral never moves). Then, holding the key's location lease, the same
fenced lease a cold move and a storage-migration purge take, so the three never act on one key at once:

1. **The claim.** An existing `object_locations` row is claimed the usual way. A key with no row gets one created
   under the claim (token prefix `ptmp_`, like a purge's) naming the store its bytes are on right now: another
   readable copy found by HEAD (Drive's own row's store, the class's read chain, the default store), or the
   leftover's own store when there is none. It never names a store that does not hold the object, and the row is
   removed again when the cleanup ends (or dropped as stranded once its claim expires).
2. **The plan** (`planLeftover`): a copy the live location names, or the store a Drive file's own row names (the
   default store when it names none), is live and never deleted (only its tracking row goes). A referenced key
   whose only copy found is the leftover keeps it (`only_copy`, logged as `storage.cold_leftover_only_copy`). Anything else is either *superseded* (the
   live copy is elsewhere) or *unreferenced* (nothing names the key: no message, attachment, body, Drive item,
   completed backup or queued send).
3. **Superseded** copies are deleted only when no retained backup (completed, queued or running, safety and
   pre-migration backups included) falls in the window `[moved_at, first_orphaned_at)` in which this copy was the
   recorded location, no enabled rule or in-flight sweep archives into its store (a move back there would reuse
   it), and the live copy reads back with the same bytes (below).
4. **Unreferenced** copies need no other copy, but the key must have been seen unreferenced for the grace period
   since the last restore (`unreferenced_since`, reset by any restore after it, since only a restore brings a
   reference back), and no retained backup may have been created before that stretch began.
5. **The delete.** Right before it, the run repeats its start-of-run checks (a restore, a cold target, a
   migration using the store) and then `confirmLeftoverClaim`, one conditional statement that only passes while
   its token is still the row's, unexpired, and the row still names the store the plan was made on. Only then is
   the object deleted; the tracking row (and, for an unreferenced key, its location row) is dropped afterwards in
   statements that check the same token.

The whole pass is skipped while a restore is active, needs recovery, finished less than an hour ago, or a full
backup's objects are being copied back, and a leftover on a store a storage migration is copying from or to, or
purging, is kept (`migrating`). Every copy it keeps gets its reason (`kept_reason`: `busy`, `confirming`,
`backup`, `only_copy`, `unverified`, `cold_target`, `migrating`, `restore`, `store_unavailable`, `lease_lost`,
`error`) and goes
to the back of the queue; Admin → Storage shows the reasons, the totals, how many are past the grace period and
the last run. Keeping a copy only costs storage; a case the rules cannot settle always keeps it.

**The residual.** An object store cannot delete conditionally on a D1 row, so once `confirmLeftoverClaim` has
passed, nothing on the object store's side stops the delete. If the claim ran out before the delete landed, any
other deleter could have taken the key in between and relied on this very copy: a second cleanup settling the
key's other leftover (two copies of a row-less key both in the read chain, each the other's "other copy"), a mover
reusing it on its own store (a sweep batch that outlived its cursor still moves to its old target), or a
migration purge. The cleanup therefore keeps that window far inside the claim (review of #479, `M1`):
`confirmLeftoverClaim` extends the claim to 15 minutes, the delete is only sent if no more than 30 seconds have
passed since the confirm was sent (otherwise the copy is kept as `lease_lost`), and on a configured S3 store the
delete request itself is aborted after 30 seconds. An abort is only the client giving up: the store may still apply
the delete. So when the delete throws, for a timeout or any other error, the cleanup does not end its claim; the
key stays claimed until the 15-minute expiry the confirm set (a key with no row keeps the claim row naming the
other copy), and every other deleter answers busy until then (review 2 of #479, `B1`). What remains is a delete
the object store applies more than about 14 minutes after it was sent, which no runtime here produces (the R2
binding and the Node file bucket cannot take a deadline, but neither queues a request for minutes). `tests/storage-cold-leftovers.test.mjs` runs every other
interleaving: a mover (to a third store, or onto the leftover's own store from a batch the cleanup cannot see), a
migration purge, a migration dropping the row and a second cleanup injected at each step of the cleanup with its
lease live or lapsed, the cleanup injected at each step of a mover and of a purge, and a cleanup that stalls after
its confirm while a second cleanup deletes the other copy.

The live copy must also hold the same bytes, not just as many (`m2`): ETags that are both single-part MD5s (32 hex
digits, no `-N`) and equal, or else, for objects up to 8 MiB, equal SHA-256 digests of both, streamed; anything that
cannot be confirmed is kept as `unverified`. One common case therefore never qualifies: a Drive file larger than
8 MiB was uploaded in parts, so its ETag on one store ends in `-N` while a cold copy made with a single PUT has a
plain MD5, and its leftover stays `unverified`. The bytes are safe either way; it only costs storage, and while such
a leftover is tracked its store cannot be deleted (`LEFTOVERS_ONLY`). To delete that store anyway, first confirm the
files are readable in Drive, then delete the leftover objects (or empty the bucket) at the provider and run
**Delete leftovers** on the store once more: a leftover whose copy is gone is cleared without a delete, after which
the store can be deleted.

`deleteStore` is refused while a rule still targets the store, `object_locations` still names it, or a sweep
still in flight targets it (`coldReferenceBlocking`), and then, checked last, while leftover candidates are on it
(`coldOrphanCount`), which is the case that offers the cleanup. Each of those checks answers "nothing" on its own
before its table exists, so the in-flight sweep check still runs on a database that has `0097` but not yet `0104`
(round-10 review, `n3`). Before `0108` the cleanup reports `skipped: "unsupported"` (409 `MIGRATION_PENDING` from
the API) and marking falls back to the `0104` columns.

The fencing token on the key's own `object_locations` row (`leaseToken`/`claimedUntil`) still matters: it is
what stops two cold moves of the exact same key from racing each other, whichever direction either is headed
(round-6/7 review, `B2`–`B4`). A key with no row yet (a store migration can leave exactly that, having just
dropped one) is claimed by creating one under the claim rather than going unprotected
(`claimOrCreateLocationLease`, round-7 review). A plain time-boxed lease (round 5's first attempt, with its own
`storage_key_leases` table) was not enough by itself, because nothing re-checked it once handed out: a move that
ran long enough for it to expire could still land its write after a second mover had already taken over the key
(round-6 review, `B3`). The token closes that instead of the timer: `recordObjectLocation` only commits while
the exact token it was given is still the one on the row and `claimedUntil` has not passed, checked and cleared
in the same statement, the same way `import_jobs.lease_until` fences a sync run's writes (above). A move renews
its token between multipart parts, and once more after the copy (or the skip) and right before that commit, so
neither a legitimately long multipart copy nor a plain single-part one loses it first; a move that falls behind
anyway has its commit refused rather than trusted, and on a refused commit it deletes nothing (round-7 review,
`B4`): a refusal means someone else has held the token since, and on that same key and target that someone may
already be a second mover (a resent batch, a redelivered queue message) that has already recorded the target
and deleted the source itself, so the target copy a refused move finds there can be the only copy left. It only
marks the target a fresh orphan candidate, under one more claim and only while the live location does not
already name it, leaving its fate to the leftover cleanup rather than deciding it here. The same-store
rewrite to R2 Infrequent Access, and its "already at target" shortcut counterpart on a cross-store rule, record
under this same fenced claim too (round-8/9 review, `m1`/`m5`): an unfenced write there could otherwise overwrite
a concurrent mover's own fenced record for a retargeted key.

**Storage-migration purge versus cold moves (round-10 review, `B7`).** A cold rule may archive into the store a
completed migration moved a class away from, and that migration's purge deletes each key's old copy there after a
size match. Unfenced, a purge racing a mover that was copying the key back into that store could delete the copy
the mover had just recorded while the mover deleted its own source, leaving no copy. Two fences close this.

- **The lease.** The purge takes the key's location lease for its check and its delete (`purgeOldCopy` in
  `src/lib/storage/migration-purge.ts`, through `withPurgeLease` in `src/lib/storage/object-locations.ts`). A live
  claim makes it keep the key and count an error ("A cold storage move is working on this object"); a key whose
  `object_locations` row names the old store is its live cold copy, never a leftover, and is skipped. A key with
  no row gets one created under the claim (token prefix `ptmp_`), naming the new store, and removed again
  afterwards. Its last statement before the object delete is `confirmPurgeLease`, which only passes while its own
  token is still the row's and unexpired, and extends it (round-11 review, `m1`); otherwise the key is kept. On
  the mover's side, its fenced record names its target in the same statement that releases its lease, so a purge
  claiming next sees the old store named and skips the key.
- **The residual.** An object store cannot delete conditionally on a D1 row, so a purge that stalls for longer
  than the lease (five minutes) between `confirmPurgeLease` and the delete call itself could still be overtaken
  by a mover in that window. The lease does not close that; the configuration does.
- **The configuration.** `updateColdRule` answers 409 `STORE_MIGRATING` for an enabled rule targeting a store a
  migration is still moving away from or has not purged (`unpurgedMigrationFrom`; cancelled jobs aside), and the
  `purge-source` migration action answers 409 while an enabled rule or a queued or running sweep targets the old
  store (`coldUseBlockingPurge`). So no sweep moves anything into a store while its purge runs.
- **Stranded claim rows (round-11 review, `m2`).** A purge that stops mid-key (a crash, a deploy) can leave its
  `ptmp_` row behind. Once its claim has expired it is dropped at the next claim of that key (by a purge or a
  cold move) and by the five-minute maintenance (`dropStrandedPurgeRows`), and `coldReferenceBlocking` never
  counts a `ptmp_` row as an object a sweep moved onto the store (`storeHoldsLocatedObjects`).

The five-minute maintenance runs `scanForOrphanCandidates` in a batch of up to 200 rows: it keyset-paginates
through `object_locations` from a cursor saved in `storage_state` (round-robin, so a backlog larger than one
batch is still fully covered over many runs instead of the same oldest rows absorbing every run forever) and
marks what looks unreferenced as a candidate, recording `unreferenced_since` on its first sighting; marking the
same live location again on later passes changes nothing. It never deletes anything; only the leftover cleanup
above does. It skips entirely while a restore is active, needs recovery (an abandoned restore, or one whose own
rollback failed, both left for the admin to resolve from the safety backup; the database is known to still be
partially restored until that runs), or finished less than an hour ago: a restore's "deletes" segment empties
`messages`, `message_attachments`, `drive_items` and `backups` before writing them back, possibly over several
queue invocations (the rollback path does the same), and since `object_locations` survives a restore as a merge
table, a sweep mid-restore would otherwise see every cold key as briefly unreferenced. A `backups` rule only
sweeps the database export document each backup makes (`backups.r2_key`), not the mail file copies a
[full backup](#full-backups) writes alongside it, which stay on their current store. **Run now**
(`POST /api/admin/storage/cold/[class]`) starts a sweep immediately; saving a rule or running it now answers 409
`MIGRATION_PENDING` before migration `0097` is applied, even once `0065` has been (`coldStorageTablesReady`). Saving a rule
(`PUT`) takes an optional `expectedUpdatedAt`, the `updatedAt` the form was loaded with (null for a class never
saved): the write is conditional on it and answers 409 `RULE_CHANGED` when the stored rule changed since, and the
answer's `updatedAt` is the stored whole-second value the next save should send.
`GET /api/admin/storage/cold` reports each class's rule and its latest sweep.
Logs: `storage.cold_errors`, `storage.cold_batch_failed`. Backups:
`storage_cold_rules` and `object_locations` are in the `system` group; unlike `storage_stores` and
`storage_routes`, a restore merges their rows into the target's current ones (`INSERT OR IGNORE`: a live row
wins, and a row only the backup has is added back) rather than keeping or replacing them wholesale, since they
are data that changes between backups, not store configuration (a restored row's own `leaseToken`/`claimedUntil`
are always stale, but harmless: either a live row already there wins outright, or the worst a stale value can
do is make the row briefly unclaimable until its `claimedUntil` passes, after which it is reclaimed exactly as
an expired one always is). `storage_cold_jobs` and `storage_cold_orphans` are internal, so neither a sweep's
progress nor a pending candidate is itself restored; a restored `object_locations` row is simply re-evaluated by
the next scan.

A restore never loses a tracked candidate's copy to the cleanup: the whole pass is off around a restore, a
superseded copy waits for every retained backup from when it was the location, and an unreferenced one for every
retained backup from before its unreferenced stretch, which a restore restarts. Keep scheduled backups for at
least as long as you would want to undo a restore; once the backups that could bring a reference back are pruned
or deleted, the cleanup may remove the copy.

### Attachment storage

**Admin → Storage → Attachment storage** (`src/app/(admin)/storage/attachment-storage-card.tsx`, `GET` and `POST /api/admin/attachment-storage`) shows how attachments are stored: files with an object of their own, files served from their raw message, rows that share another row's object, and the received or imported files **Reclaim space** has not looked at yet. Starting or stopping a job takes the primary admin and a same-origin request; reading the counts takes any admin. See `docs/specs/attachments-once.md` §5.5.

- **Jobs.** **Reclaim space** (`reclaim`) turns 'object' rows of received and imported mail into 'raw' rows where the raw message holds exactly their bytes, marks the rest as looked at (`storage_checked_at`), and deletes objects no row names any more; it is refused, and a running one stops with `stopReason: "raw_index_off"`, while `ATTACHMENT_RAW_INDEX` is off. **Restore separate copies** (`materialize`) writes an object for every 'raw' row (with its digest checked), then an own copy for every row naming an object another row keeps (the row whose own key it is, else the oldest). That is the step before a rollback: [Materialize, then roll back](runbooks/recovery.md#materialize-then-roll-back). Every change is a conditional update naming the state it expects. Every copy goes to a fresh key no row has named (`attachments/<messageId>/<id>-<suffix>`, `freshAttachmentObjectKey`), never the row's old key, which a forward or a sent message may still share; a copy whose update then matched nothing is deleted again, and only while no row names it. The lazy repair of a 'raw' row that fails its digest writes the same kind of key. Only one job runs at a time (409 `JOB_RUNNING`).
- **Batches.** Each batch is an `attachments.storage` message on `kite-outbound` (both runtimes) carrying the job id and batch number. A batch takes up to 25 messages (reclaim) or 50 rows, at most 64 MiB of reads and 300 storage and database operations, and starts no new item after 20 seconds; it always moves the keyset cursor (message id for reclaim, attachment id otherwise). The job state is one JSON value in `app_settings.attachment_storage_job` (migration 0090, read and written with plain SQL so settings saves work before it), swapped with compare-and-set: a delivery claims a 60-second lease, a message for another batch is dropped, and a redelivery that finds the lease held comes back when it runs out, so a batch killed part way runs again from the old cursor. Its items are not counted again (they are no longer selected), so the card's totals can come out lower than what changed after such a kill; the counts above the job always come from the rows. Five failed batches in a row fail the job. The five-minute cron sends the batch of a job that stopped more than two minutes ago again, but only within an hour of its last batch, so a restored backup's old job state starts nothing; the card shows such a job as interrupted and its button resumes it.
- **Logs.** `attachment.reclaim_converted` (ids and the freed key, written before the clean-up, so a batch killed in between still names an object it may leave behind), `attachment.storage_job_finished`, `attachment.storage_job_stopped`, `attachment.storage_job_batch_failed`, `attachment.reclaim_failed` and `attachment.storage_job_row_failed` (ids only), `attachment.storage_job_maintenance_failed`.
- **Audit log.** `attachments.storage_job_started`, `attachments.storage_job_resumed` and `attachments.storage_job_cancelled`, with the job id and direction.
- **`ATTACHMENT_STORAGE_TEST_HOOKS` (dev and test only).** Lets a start carry `testCrashAfter`, which makes the job's next batch die after that many items without recording anything, as a killed isolate would. `node scripts/attachment-storage-check.mjs` uses it against `npm run dev` to check that a killed materialize and reclaim converge. Ignored when `NODE_ENV` is `production`.

### Search by meaning

**Admin → Agent → Search by meaning** (`src/components/agent/semantic-search-admin-settings.tsx`, `GET`/`PUT`/`POST /api/admin/semantic-search`), primary admin only, `docs/specs/semantic-search.md`. Off by default.

- **Drain.** `processEmbeddingBatch` (`src/lib/semantic/indexer.ts`) claims up to 32 `pending` rows (or `running` rows whose lease expired) from `message_embeddings`, re-checks eligibility, embeds the still-eligible ones under one spend reservation and upserts their vectors. Triggered by `{ kind: "search.embed" }` on `AGENT_QUEUE` after a message is stored or sent (cheap and idempotent), and by up to 4 batches per cron tick on Workers (`*/5 * * * *`) and 2 per tick on Node (every minute).
- **Backfill.** `runSemanticBackfillTick` (`src/lib/semantic/backfill.ts`) inserts `pending` rows for up to 5,000 more eligible messages per tick, newest first from `app_settings.semantic_backfill_cursor`, gated by `semantic_backfill_cap_share` of the install's daily spend cap (new mail is not gated this way: it keeps being indexed until the full cap). **Pause the backfill** in Admin stops only this; live indexing continues.
- **Rebuild index** sets every row of a mailbox that is still allowed (`semantic_index` on, `ai_disabled` off) back to `pending`; a row whose content hash has not changed since it was last indexed is skipped at no cost, so a rebuild after a quiet period is usually cheap.
- **Clear stale vectors** removes vectors with no matching `message_embeddings` row, for an index left with orphans after a restore into a different database. Only the stores with a real table to list support this (Node's `data/vectors.sqlite`, the dev/e2e test store); Vectorize's binding cannot list its own vectors, so this answers unsupported on Workers.
- **Tombstones.** A deleted message's vectors are queued in `message_embedding_deletes` by a database trigger and drained (`deleteByIds`, up to 1,000 per run) at the end of every drain batch, whether or not anything was claimed.
- **The vector store.** Workers uses the `VECTORIZE` binding (index `kite-messages`, created once by hand before the binding ships — section 10 of the spec); Node uses a brute-force, int8-quantised store over `data/vectors.sqlite`, never the main database.
- **Audit log.** `search.semantic_enabled`, `search.semantic_disabled`, `search.semantic_rebuild`, `search.semantic_clear_stale` (install actions) and `search.mailbox_semantic_index` (the per-mailbox switch).

### Import jobs

IMAP imports (`src/lib/import/`) run as `import.imap` messages on the agent queue, one run of up to 200 messages or four minutes at a time, and hand the job on to the next message. A run may take longer than its budget by one IMAP command (up to ten minutes), so the capability timeout is 14 minutes, just under the 15-minute limit of a queue invocation. A run holds its job through a lease (`import_jobs.lease_until`): only a run that finds the lease empty or expired can claim the job, and jobs on the same source account run one at a time.

- **Heartbeat.** While a run is alive it renews the lease every minute (`startLeaseHeartbeat`), so the lease is three minutes and a command that takes up to ten minutes does not lose it. A beat that fails is logged (`import.lease_beat_failed`) and retried at the next one. The run stops the heartbeat only after it has closed the source connection, so the lease cannot run out while the socket is still open.
- **Fencing.** The exact `lease_until` value a run last wrote is its token. Every write of a run to the job (progress and the lease renewal in one statement, each folder's progress and status, a beat, handing the job on, an error, finishing, releasing) applies only while the job still carries that value, and a new claim always writes a later one. A run whose lease ran out and was claimed by another therefore cannot save progress, extend or clear the new lease, or finish the job: it finds the write refused (`import.lease_lost` at info level), closes its connection and stops. Pause and Resume keep `lease_until`, so the token survives them; Cancel and a finished job clear it, so a stale run stops too. What such a run already imported is skipped by the other run (duplicate detection).
- **Pause and Resume.** Pause keeps the lease until the running batch stops, so Resume right after cannot start a second run beside it; the run that was running takes the job back, or hands it on, when it stops. Resume also queues a second `import.imap` message delayed to the lease's expiry. Normally it finds the lease held and leaves; if the worker died, nobody renews or releases the lease, and that message claims the job within three minutes of the last beat. If it fires a moment before the lease runs out, the five-minute cron picks the job up on its next tick.
- **Cancel** closes the folders of an account job that were not finished (status `skipped`), and a run that was in flight when Cancel landed, or that fails, closes the ones it left open and stops instead of opening the next folder.
- **Stalled jobs.** The five-minute cron re-queues active jobs whose lease has expired and that have not been updated for two minutes, and cancels jobs paused for more than seven days (erasing their saved password).

### Connected accounts

Connected accounts (`src/lib/external-accounts/`, migration 0079, user guide in [Connected accounts](external-accounts.md)) store sealed IMAP passwords. Connecting needs `APP_ENCRYPTION_KEY`; changing that key makes every saved password unreadable, and the accounts then show **Sign-in failed** until their owners reconnect them.

- **Install switch and permission.** Admin → General → **Allow connected accounts** (`app_settings.external_accounts_enabled`) and `users.can_connect_accounts`. Turning either off sets `external_accounts.suspended_at` on every affected account that still holds a password, whatever its status; edits never move it. The daily 02:00 UTC run (`eraseIdleExternalCredentials`, on both runtimes) erases each password 30 days after its `suspended_at`, marks the account `disabled` and writes an `external_account.credentials_erased` audit row; a failure is logged as `external.credentials_erase_failed`. Turning access back on within the 30 days clears `suspended_at`.
- **Connection attempts** are limited to 10 per user in 10 minutes. Each attempt first writes an `external_account.connection_tested` audit row and then counts the rows in the window, including its own, so parallel requests cannot slip past the limit (no rate-limit binding needed); past it they answer 429. Provider detection (`GET /api/external-accounts/detect`) uses the `LOGIN_RATE_LIMIT` binding per user.
- **Import sign-ins.** The import routes that sign in to a server the user names count failed sign-ins per user (10 in 10 minutes, 5 per server) through `import.sign_in_attempt` audit rows, written before the sign-in and removed when it works, so only failures stay; see [Mail import](modules.md#failed-sign-ins-and-oversized-messages). Past the limit they answer 429 with `Retry-After`. The rows are ordinary audit rows; no rate-limit binding is involved.
- **Verification codes** (`identity-verification.ts`, migration 0089). Codes for send-as addresses go out through `sendSystemEmail`, so they need a domain that can send (otherwise the request answers 503 `CODE_NOT_SENT` and a failure is logged as `external.identity_code_failed`). Each request first writes an `external_identity.code_attempted` row and counts the user's hour (5); only a request within it writes `external_identity.code_requested` with the address and counts 3 per user and address an hour and 10 per address a day (by `json_extract(metadata, '$.address')`), answering 429 past any. An address with 10 `external_identity.verify_failed` rows in a day gets no new code or try; wrong codes are also limited to 5 per code and, in bursts, by `LOGIN_RATE_LIMIT` (key `external-identity-verify:<user>`). `external_identity.verified`, `.verify_failed` and `.revoked` are audited with the address, never the code.
- **Imports from an account** keep no password: each run calls `moduleHost.accounts.sourceLogin` with its job id, core reads the job's owner and account itself, and a removed account fails the job with "The account was removed".
- **Backups** export `external_accounts` with an empty `secret`, and a restore sets every account to `auth_failed` with "Reconnect after restore". A message whose `external_account_id` names an account the backup does not hold (one connected while the backup was being written) is restored with the column empty instead of failing the restore.
- **Sync** (`sync.ts`, spec §6.3). The 5-minute cron (`planExternalSync`, from `worker.ts` and `server/runtime/scheduler.ts`) claims up to 200 due accounts (`sync_enabled`, a password, not suspended, status `active` or `error`, `next_sync_at` passed) in one `UPDATE … RETURNING` that pushes `next_sync_at` 15 minutes ahead, and sends one `{ kind: "accounts.sync", accountId }` per account on `AGENT_QUEUE` (in batches of 100; no new binding). Nothing is planned while the install switch is off or before migration 0079. A run takes the account's 15-minute lease (`lease_until`), checks the switch, the permission, a disabled owner and full access to the target mailbox again, signs in, `EXAMINE`s INBOX and stops there when `UIDNEXT` says nothing arrived. Otherwise it reads flags and sizes with `UID FETCH n:<UIDNEXT − 1> (UID FLAGS INTERNALDATE RFC822.SIZE)`, fetches bodies in steps of at most 25 messages and 90% of the connection's FETCH limit (48 MB Workers, 96 MB Node), checking before each step that the account may still bring in mail (at most 200 messages or 4 minutes per run; the rest continues on a run queued at once); a FETCH that fails is retried message by message on a new connection, the cursor saved after each, and a message that still fails is skipped and named on the account. A run stops 2 minutes before its 15-minute lease ends and caps each IMAP command so none runs past that. It writes each to the Mail store at `external/<accountId>/<uidvalidity>/<uid>.eml` and sends it on `INBOUND_QUEUE` with `source: { kind: "external", accountId, read, starred }`; the cursor (`external_account_folders.last_uid`) advances after each step, only while the run holds its lease. A run that never released its lease (stopped by the platform) is counted as a transient failure by the next one. Messages over 25 MB are skipped and named in the account's recent problems. A new `UIDVALIDITY` resets the cursor to the last two days (`UID SEARCH SINCE`) and the Message-ID check drops what Kite has. **Check now** (`POST /api/external-accounts/[id]/sync`) queues a run at most once a minute.
- **Delivery** (`src/lib/email/inbound-external.ts`) puts synced mail into the account's mailbox through the shared delivery half (`deliverInboundMessage` in `inbound-deliver.ts`): no domain routing, reject rules, account forwarding or auto-reply; a message whose Message-ID the mailbox already holds is dropped with its object; an object whose account was removed is deleted, and one whose owner is refused for now is deleted with the account's cursor moved back so it is fetched again later. Duplicates are matched only against the same account's mail, imports and Kite's own sends. Synced mail belongs to the mailbox's owner. Only Gmail and Google Workspace accounts get the provider's topmost `Authentication-Results` (authserv-id `mx.google.com`, with a `Received … by mx.google.com` above it).
- **Errors** (`classifySyncError`, `sync-utils.ts`). A failed sign-in or a password the key no longer opens sets `auth_failed`, a certificate problem `tls_failed`, a missing INBOX or a server Kite refuses `error`; all three stop checking (`next_sync_at` empty) until the owner reconnects, edits or presses Check now. Throttling (`[THROTTLED]`, `[LIMIT]`) retries from 15 minutes, other failures (timeouts, `[UNAVAILABLE]`, DNS) from twice the interval, doubling to at most 6 hours with ±20% jitter; after a day of failures (three or more in a row) the account shows `error` and is tried every 6 hours. State changes write `external_account.sync_failed` (with the class, never server text or addresses) and `external_account.sync_recovered` audit rows; a newly failed sign-in sends the owner a realtime notice once, and `GET /api/external-accounts/attention` feeds the sidebar notice. Logs: `external.sync.checked`, `external.sync.failed`, `external.sync.refused_at_delivery`, `external.sync.duplicate_dropped`, `external.sync.backlog`, `external.sync_plan_failed` (account ids, counts and the class only).
- **Capacity.** One tick claims at most 200 accounts, so at the 5-minute interval one install checks about 2,400 accounts an hour; more due accounts wait for later ticks, oldest first, and each tick that leaves some behind logs `external.sync.backlog` with how many are still due (raise the interval of some accounts, or expect checks later than their interval). On Workers each run is its own queue invocation (`AGENT_QUEUE` batch size 1) and holds one socket and at most one FETCH (48 MB) in memory. On Node the agent queue runs at most five messages at once in the server process, so five syncs (or imports, or agent jobs) share it, each holding up to one 96 MB FETCH in memory; plan memory for that, and expect a large backlog to drain at five accounts at a time. Analytics Engine gets an `external_sync` event per run (`new_mail`, `checked` or the failure class).
- **Microsoft sign-in** (migration 0105, `src/lib/external-accounts/oauth-*.ts`). The owner's Entra registration is `app_settings.oauth_microsoft_client` (sealed) or the `MICROSOFT_OAUTH_*` variables; sign-ins in progress are `oauth_states` rows (10 minutes, single-use, pruned daily). Access tokens are renewed from the sealed refresh token five minutes before they expire, at most one stored per renewal (`oauth_token_version`). Logs: `external.oauth.refreshed`, `external.oauth.refresh_failed` (account id, `kind` reauth, client or transient, and Microsoft's AADSTS code), `external.oauth.code_refused`, `external.oauth.imap_refused`, `external.oauth.callback_failed`, `external.oauth_client_unreadable`; never a token, a code or the client secret. Audit: `external_account.oauth_client_changed` when the owner saves or removes the registration (client ID and tenant only). An expired client secret shows on every Microsoft account as "Microsoft refused this Kite's app registration" and they retry with backoff; replacing the secret is enough.
- **Google sign-in** (migration 0111, the same `oauth-*.ts` files plus `oauth-google-*.ts`). The owner's OAuth client is `app_settings.oauth_google_client` (sealed) or the `GOOGLE_OAUTH_*` variables; everything else is shared with Microsoft sign-in, and the log lines above carry `provider` (`microsoft` or `google`), with Google's OAuth error (`invalid_grant`, `invalid_client`) as `code`. Audit: `external_account.oauth_client_changed` with `provider: "google"` (client ID and Workspace domain only). A deleted client secret shows as "Google refused this Kite's app registration" and the accounts retry; while the app is in Google's **Testing** status every Google account shows **Sign-in failed** a week after it was connected, which is Google's limit, not a fault (see `docs/providers.md#google-sign-in-for-connected-accounts`).
- **Send-as** (migration 0083, `external_accounts.smtp_verified_at`) submits through the account's own SMTP server (`src/lib/external-accounts/submit.ts`). Logs: `external.submit.sent` and `external.submit.failed` (account id, message id, attempt, `action` retry or fail, `deliveryUnknown`, `authFailed`; never addresses, credentials or server text), `external.append_sent.saved` and `external.append_sent.failed` for the Sent copy (`accounts.append_sent` messages on `OUTBOUND_QUEUE`, three tries). A `4xx` puts the outbound job back to `queued` with the reply in `outbound_jobs.error` and re-sends `email.scheduled` with `attempt` after 60 s, then 300 s; a send whose connection broke after the data went out fails as "Delivery unknown" and is never retried. The sent bytes are kept at `sent/<messageId>.eml` in the Mail store and named on the queued row (`raw_r2_key`) before submission, which storage migration moves like any raw message; a send that certainly did not go out deletes them, "delivery unknown" keeps them. While a submission runs it renews `outbound_jobs.updated_at` every minute and once more just before `DATA` (refusing to send when the job was taken back), so the 10-minute stalled-send recovery never fires during a slow provider's answer. Memory: on Workers (128 MB isolates) a message near the 25 MB limit is held as attachments plus its MIME bytes, about twice its size; Kite streams the dot-stuffing but not the MIME build.

## Recovery and data handling

Start with [incident response](runbooks/incident.md),
[email delivery triage](runbooks/mail-delivery.md), or
[backup and deployment recovery](runbooks/recovery.md).
Use [PII handling](pii-handling.md) for all evidence.

## Documentation upkeep

Run `node scripts/docs-generate.mjs` after route exports change, and
`node scripts/docs-check.mjs` before handoff. The generated inventory describes
paths and explicit methods, not authentication, schemas or an OpenAPI contract;
update `docs/api.md` for behavior changes. The freshness check verifies structural
contracts rather than claiming that prose is current solely from timestamps.

## Known security debt

The October 2026 dependency review still reports high and moderate npm
advisories after the critical Next.js fix. Passing source scans do not clear
dependency advisories. Inspect `npm audit` and `npm audit --omit=dev`, trace each
affected dependency/override and prepare a tested update; do not apply forced
major updates or waive advisories simply to make validation pass. The lockfile
is the source of truth for the deployment under review.
