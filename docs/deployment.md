# Deployment and configuration

This guide covers Cloudflare deployment, runtime configuration, database backups, and application updates.

## Overview

Set up Kite in four steps:

1. **Create `CF_TOKEN`:** a Cloudflare API token Kite uses at runtime to manage DNS and Email Routing for your domains, and once, at setup, to turn on direct Drive uploads to R2.
2. **Deploy the app:** use the Deploy to Cloudflare button and keep the app name `kite`.
3. **Complete setup:** open `/setup` on the deployed app to check the installation and create the first admin account. This also turns on fast Drive uploads (direct to R2).
4. **Connect your domain:** add a domain managed by the same Cloudflare account and choose which service receives its mail. Kite configures Email Routing and, when selected, Email Sending, then helps you create the first mailbox. Resend and Amazon SES are alternatives to Cloudflare for receiving and sending; see [Sending and receiving providers](providers.md).

Once the first mailbox exists, a "Get started" checklist on the admin overview walks through the optional parts — inviting people, modules, phishing lookups, an AI provider, backups — with a link to the page that does each one. Nothing on it is required; dismissing it leaves a "Show it again" link in its place.

### Everything you have to provide

| Setting | Where | When | Notes |
| --- | --- | --- | --- |
| App (Worker) name `kite` | Deploy button's name field | Deploy | Must stay exactly `kite`. Email Routing rules and the Worker's binding to itself use that name, so a different name breaks receiving mail. The setup page warns when a `workers.dev` address does not start with `kite`. |
| `CF_TOKEN` (secret) | Deploy button | Deploy | Account API token, see step 1. Setup makes a live call to Cloudflare and shows a red error if the token is rejected. With the R2 and API-token permissions it also turns on direct Drive uploads. |
| `SETUP_TOKEN` (secret) | Deploy button | Deploy | A long random string, at least 16 characters, not the example value. Opens `/setup`. |
| `APP_ENCRYPTION_KEY` (secret) | Deploy button | Deploy | A long random string, at least 16 characters, not the example value. First-run setup in production stops until you replace the example. |
| `APP_URL` (variable) | Worker **Settings → Variables and secrets** | After the first deploy | The public HTTPS address, for example `https://kite.<your-subdomain>.workers.dev`. The setup page shows the exact value. Needed for password reset emails and for receiving through Resend or Amazon SES. |
| `SEND_LIMIT_PER_HOUR`, `SEND_LIMIT_PER_DAY` (variables) | Worker **Settings → Variables and secrets** | Optional | Per-user sending allowance, default 100 an hour and 500 a day; `0` removes a limit. See [Sending and deliverability](sending-and-deliverability.md#limits-and-abuse-protection). |
| `KITE_TELEMETRY` (variable) | Worker **Settings → Variables and secrets** | Optional | `0` (or `false`, `off`, `no`) turns usage statistics off for the deployment: nothing is sent, the setup switch is off and locked, no notice appears, and the owner cannot turn them on under **Admin → General** (only off). Without it statistics are on by default, explained in the first-run setup, and an existing install's owner gets a notice first, and reports start at the first 02:00 UTC run at least an hour after the owner saw it. No value turns them on. See [Privacy](privacy.md#usage-statistics). |
| `KITE_TELEMETRY_URL` (variable) | Worker **Settings → Variables and secrets** | Optional | Sends the daily usage heartbeat, unless statistics are off, to this https address instead of the project's collector at `https://kite-telemetry.midego.net/v1/heartbeat`, run by the Kite project on Cloudflare. An empty value sends nothing. |
| `URLHAUS_AUTH_KEY` (secret) | Worker **Settings → Variables and secrets** | Optional | A free abuse.ch Auth-Key. Kite then checks links, link hosts and attachment hashes of risky incoming mail against URLhaus and ThreatFox. `ABUSE_CH_AUTH_KEY` is accepted as another name; `URLHAUS_AUTH_KEY` wins when both are set. Instead of a secret, the owner can save the key under **Admin → General → Threat lookups**; a secret takes precedence. **Test key** there checks either. See [Spam protection](spam-protection.md#urlhaus-and-threatfox-lookups-optional). |

Generate random values with `openssl rand -hex 32`, or with `node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"` if you do not have OpenSSL.

## Step 1: Set up CF_TOKEN

Cloudflare does not pass its own deployment token to the app, so Kite needs a separate token.

1. In the Cloudflare dashboard, open **Manage Account → Account API Tokens** and create a custom token.
2. Add a policy for the zones you plan to connect (**Specified zones**, or **All zones** in the account) with these permissions:
   - **DNS & Zones → DNS: Edit**, so the confirmed setup flow can publish and replace MX records.
   - **DNS & Zones → Zone: Read**
   - **DNS & Zones → Zone Settings: Edit**
   - **Email & Messaging → Email Routing Rules: Edit**
3. If Kite will send mail through Cloudflare, add a policy for the account with **Email & Messaging → Email Sending: Edit**.
4. For fast Drive uploads, which setup turns on by default, add to the account policy **Storage & databases → Workers R2 Storage: Edit** and **Account → Account API Tokens: Edit**. See [Direct uploads at setup](#direct-uploads-at-setup) for what Kite does with them and how to take the second one away afterwards.
5. Create the token and copy its secret. You need it in step 2.

Copy-paste checklist for the token:

- [ ] Account API token (Manage Account → Account API Tokens), not a User API token or the Global API Key.
- [ ] Zone resources include every domain you will connect (or **All zones**).
- [ ] Zone permissions: **DNS: Edit**, **Zone: Read**, **Zone Settings: Edit**, **Email Routing Rules: Edit**.
- [ ] Account permission **Email Sending: Edit**, if Cloudflare will send mail.
- [ ] Account permissions **Workers R2 Storage: Edit** and **Account API Tokens: Edit**, for direct uploads (you may remove the second after setup).
- [ ] You copied the secret shown once at the end, not the token ID, and did not add `Bearer`.

Sending through Cloudflare also needs a Workers paid plan and the domain on-boarded under **Compute → Email Service → Email Sending**. After setup, expand the domain under **Admin → Domains** to configure DKIM and DMARC.

Use only the token secret: not the word `Bearer`, and not the token ID. The token must belong to the same Cloudflare account as the domains you connect. To check it, see [Troubleshooting](troubleshooting.md).

## Step 2: Deploy Kite

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/midego1/kite)

1. Click **Deploy to Cloudflare** and sign in to Cloudflare if prompted.
2. Choose the Cloudflare account that owns the domain you want to use.
3. Keep the app name exactly `kite`. Email Routing rules and the Worker's binding to itself use that name, so another name breaks receiving mail. Cloudflare creates the database, bucket and queues.
4. When Cloudflare asks for secrets, enter:
   - `CF_TOKEN`: the token from step 1.
   - `SETUP_TOKEN`: a long random string of your own, for example from `openssl rand -hex 32`. Until the first admin exists, setup only runs with this token, so nobody else who finds the URL can claim the installation. Kite refuses the example value and anything shorter than 16 characters.
   - `APP_ENCRYPTION_KEY`: another long random string (replace the example value). It encrypts provider keys and webhook secrets stored in D1. Keep a copy: changing or losing it makes those values unreadable. First-run setup in production refuses the example value and anything shorter than 16 characters; nothing is encrypted yet at that point, so it is safe to replace.
5. Start the deployment and wait for Cloudflare to finish.

Then, under the Worker's **Settings → Variables and secrets**, add `APP_URL` (variable): the app's public HTTPS address, for example `https://kite.<your-subdomain>.workers.dev`. Cloudflare shows the address when the deploy finishes, and the setup page in step 3 shows the exact value to copy. Password reset links, and receiving through Resend or SES, need it. It cannot be asked for at deploy time because the address does not exist yet.

If you installed before `APP_ENCRYPTION_KEY` was asked for at deploy time, add it as a secret under **Variables and secrets** yourself. Keys already stored as plain text keep working and are encrypted the next time they are saved.

## Step 3: Complete Kite setup

1. Open `/setup?setup_token=<your SETUP_TOKEN>` on the deployed Worker, or open `/setup` and enter the token when asked.
2. Let Kite check the configuration and initialize the empty D1 database. The first screen lists every check:
   - **Red** items stop setup until you fix them: missing or rejected `CF_TOKEN` (Kite asks Cloudflare for one zone to prove the token works), a missing D1 binding, or an `APP_ENCRYPTION_KEY` that is the example value or too short.
   - **Amber** items are recommended and do not stop setup: no `APP_ENCRYPTION_KEY`, no `APP_URL` (the message shows the value to use), an `APP_URL` that is not HTTPS or does not match the address you opened, a token that cannot see any zone, or a Worker that does not look like it is named `kite`.
   - After changing a variable or secret, redeploy if Cloudflare asks you to, reload the page and use **Check again**.
3. Create the first admin account.

Setup applies the committed migrations through the Worker's D1 binding before creating the first admin account.

### Direct uploads at setup

Fast Drive uploads are a standard part of setup, not an extra. Without them every Drive upload passes through the Worker in 32 MiB parts; with them browsers upload straight to R2 in 64 MiB parts with signed URLs. When you create the admin account, Kite uses `CF_TOKEN` to:

1. find the account (`CF_ACCOUNT_ID`; else the account of the domain you just connected, which **Zone: Read** already covers; else the one account the token can see, which needs **Account Settings: Read**, so set `CF_ACCOUNT_ID` when you skip DNS setup) and the `kite-raw` bucket,
2. create an account API token named "Kite direct uploads: kite-raw (default, <attempt>)" with only **Workers R2 Storage Bucket Item Write** on that bucket (read, write and list objects, nothing else); its id is the S3 access key ID and the SHA-256 of its value the secret, as Cloudflare's R2 documentation describes,
3. set the bucket's CORS rule for the app's origin (and `APP_URL`),
4. wait until the new keys work, check that they reach the Worker's own bucket, run the same checks as **Test connection**, and save the keys encrypted, exactly like a manual entry.

The token value is never stored, returned or logged; the audit log records `storage.auto_setup` with the bucket and the outcome. If any step fails (a permission is missing, Cloudflare is slow, the bucket has another name), setup still finishes: the Storage page and the Admin overview then show "Direct uploads are off: set up (2 min)" with the reason, the permission to add, **Set up automatically** to try again in one click, and the guided manual steps.

The whole setup has a time budget (45 seconds during registration, 60 from the Storage page) that includes cleaning up after a failure, so it never keeps running after the page has its answer.

**Security trade-off.** **Account API Tokens: Edit** lets `CF_TOKEN` create new API tokens with *any* permission on your account, not just R2 ones. While `CF_TOKEN` has it, anyone who obtains that token (a leaked Worker secret, a copied `.dev.vars`) can mint a token that controls your whole Cloudflare account. Kite only uses it when setup runs or you select **Set up automatically** or **Create bucket and connect**. Grant it for the setup and then remove it from `CF_TOKEN` in the dashboard (Manage Account → Account API Tokens → edit the token); the bucket token Kite created keeps working.

**Tokens outlive stores.** Each token Kite creates is named "Kite direct uploads: <bucket> (<jurisdiction>, <attempt>)" and stays in your account until you delete it: deleting a store in Kite, or turning direct uploads off, does not delete its token, so delete it under Manage Account → Account API Tokens too. Kite refuses to create a second token for a bucket one of its R2 stores already uses; edit that store (or delete it and its token) instead. **Workers R2 Storage: Edit** stays useful for creating buckets later and can be removed too if you never will.

## Step 4: Connect your primary domain and create a mailbox

1. Enter a domain that already uses Cloudflare DNS on the same account as your `CF_TOKEN`.
2. Continue while Kite enables Email Routing and configures the routing and sending DNS records.
3. Choose the address for your first mailbox and finish setup.
4. Open the inbox and send a test message to the new address.

If the domain's DNS is not ready yet (for example, it is not on Cloudflare yet), turn on **Skip DNS setup** in the domain step. Kite then records the domain without checking or changing any DNS and skips the MX check; mail does not arrive until the records are set. See [Skipping DNS setup](providers.md#skipping-dns-setup).

To connect more domains later, open **Admin → Domains**, select **Add** next to a domain under **In Cloudflare, not added yet** (or **New domain** and enter the hostname) and choose the receiving service (or turn on **Skip DNS setup** to set the records up later). With Cloudflare, Kite configures Email Routing and Email Sending automatically. With Resend or Amazon SES, add the provider's credentials and run its setup from the domain page; see [Sending and receiving providers](providers.md). `CF_TOKEN` is still needed in every case, because Cloudflare manages the domain's DNS.

Resend and SES receive mail by calling your app, so set `APP_URL` to the app's public HTTPS address before setting them up for receiving.

## First 10 minutes: when something goes wrong

| What you see | Likely cause | Fix |
| --- | --- | --- |
| The Worker is not called `kite` (the setup page shows an amber "Worker name" warning on a `workers.dev` address) | The app name was changed in the deploy form | Deploy again with the name `kite` and delete the other Worker. |
| `/setup` says "Set a SETUP_TOKEN secret" or "SETUP_TOKEN is the example value" | The secret is missing, short or the example | Set a long random `SETUP_TOKEN` under **Variables and secrets**, redeploy, reload. |
| Red "Cloudflare API credentials" | `CF_TOKEN` was not set | Add it as a secret and redeploy. |
| Red "Cloudflare token works" with error 9109 or 10000 | Wrong value (token ID, `Bearer`, a User token) or missing permissions | Recreate the token with the checklist in step 1 and see [Troubleshooting](troubleshooting.md). |
| Red "Encryption key" | `APP_ENCRYPTION_KEY` is still the example value | Replace it with `openssl rand -hex 32` output. |
| Amber "Public address" | `APP_URL` is not set | Add the variable shown in the message. |
| The domain step cannot find your domain | The domain is not an active zone in the token's account, or the token's zone resources leave it out | Add the zone to Cloudflare and wait until it is active, then include it in the token's zone resources. |
| MX conflict | Another mail service already owns the domain's MX records | Confirm the replacement in the wizard, or keep the other service and do not connect that domain. |
| "Direct uploads are off: set up (2 min)" on Admin → Storage or the Admin overview | `CF_TOKEN` lacks **Workers R2 Storage: Edit** or **Account API Tokens: Edit** (the item names which), or the Worker's bucket is not `kite-raw` | Add the permission and select **Set up automatically**, pick the right bucket, or follow the guided steps. See [Direct uploads at setup](#direct-uploads-at-setup). |
| D1 error 7404 | `database_id` from another account | See [Troubleshooting](troubleshooting.md#d1-error-7404-database-could-not-be-found). |

## Manual deployment

Install dependencies, configure the Cloudflare bindings in `wrangler.jsonc`, and run:

```bash
npm install
npm run deploy:local
```

The local deploy command builds with vinext and uploads the complete Worker with Wrangler. The Cloudflare Vite plugin generates `dist/server/wrangler.json` and redirects Wrangler to that build. It does not modify D1. The complete Worker is required because `worker.ts` also handles inbound email, queues, scheduled backups, and the real-time Durable Object.

For manual recovery, pending migrations can still be applied with:

```bash
npm run db:migrate:remote
```

The `database_id` in `wrangler.jsonc` is a default value: the Deploy to Cloudflare button replaces it with the ID of the database it creates in your account. For a manual deploy or remote migrations, set the ID of your own `kite` database.

## Database backups

Kite exports its D1 records as JSON and stores the backup files in the store routed for Backups under **Admin → Storage** (the `BUCKET` R2 binding by default). Existing backup files may remain in the previous or default store. These record exports do not include object contents. Turn on **Include mail files** to have each backup also copy raw mail, attachments and large message bodies next to it, with a manifest and a **Restore mail files** action ([full backups](operations.md#full-backups)); otherwise, and always for Drive files, separately back up every bucket holding mail or Drive objects, including old stores retained during migration (and the data directory's `blobs` folder for the default store on Node). New installs back up daily and keep 14 days of backups, and while **Include mail files** is on, the last complete backup stays however old it is until a newer one is complete, with the switch off 30 days past the limit ([retention](operations.md#retention-for-new-installs)); existing installs keep their settings. A cron trigger in `wrangler.jsonc` runs daily at 02:00 UTC and applies the schedule selected under **Admin → Backups**. A manual backup queues the same record export on the `kite-outbound` queue and its consumer writes the file, so the admin request never waits for a large export. A backup left queued or running for more than 30 minutes is marked failed by the five-minute cron and by the Backups page itself. The admin overview shows the latest successful backup, its size and duration, and warns when the latest run failed.

Restore a backup from its row in the backup history, which reads the stored file by range, or upload a downloaded file with **Restore from backup**. Either way the backup is validated before anything changes, a safety backup of the current data is saved first, and the rows are written in batches, so a backup larger than Worker memory restores. See [Backups and restore](operations.md#backups-and-restore).

Deploy the complete Worker with `npm run deploy` whenever the cron trigger is added or changed.

## Object storage (optional)

By default every file Kite keeps (raw mail, attachments, Drive files, backups) is in the `BUCKET` R2 binding (`kite-raw`), and nothing below is needed. **Admin → Storage** (primary admin only) can add S3-compatible stores and choose, separately for Mail, Drive and Backups, which store new objects go to. It needs `APP_ENCRYPTION_KEY`: store keys are only ever saved encrypted, and the page refuses to add a store without it.

- **Direct Drive uploads to R2 (on by default).** Setup turns them on (see [Direct uploads at setup](#direct-uploads-at-setup)). Until they are on, the Storage page and the Admin overview (under **Needs attention**) show "Direct uploads are off: set up (2 min)" (with why the automatic setup failed, if it ran) until you set them up or select **Dismiss**, and Drive settings recommends them. **Enable direct uploads** on the Default row starts with **Set up automatically** when `CF_TOKEN` is available: one click creates a bucket-only token, sets the CORS rule, checks and saves (pick the Worker's bucket from the list if it is not `kite-raw`). A refusal names the permission `CF_TOKEN` lacks, and the four guided steps below it stay as the manual fallback: they link to your account's **R2 → Manage API tokens** page, say which permission to grant (**Object Read & Write**, applied to `kite-raw` only), ask for the token's Access Key ID and Secret Access Key and your Cloudflare account ID (or the bucket's S3 API URL, from which it takes the ID), build the endpoint `https://<account id>.r2.cloudflarestorage.com` (or `.eu.` for an EU jurisdiction bucket) and offer **Test connection** before **Save and enable**. Browsers then send 64 MiB parts straight to the bucket with signed URLs, and signed-in downloads of 8 MiB or more redirect to a five-minute signed link. On the self-hosted Node runtime files stay in the data directory and there is nothing to set up; an S3 store there uses direct transfers once its CORS rule passes.
- **A new R2 bucket in one click.** In **Add store** with **Cloudflare R2**, **Connect R2 in one click** creates a bucket (named after what it is for, such as `kite-drive` or `kite-backups`, with an optional location and jurisdiction) or connects one picked from the account's buckets, then creates the bucket-only token, sets the CORS rule, checks and saves, with the progress listed step by step. When the name is taken in your account, **Use the existing** connects that bucket instead. It needs the same two permissions; without them the form below works as before.
- **Another store.** **Add store** groups the form into Where, Credentials and Direct uploads. Presets fill and lock what follows from the provider: Cloudflare R2 asks only for the account ID (region `auto`, path-style); Amazon S3, Backblaze B2, Wasabi and Hetzner pick the region from a list and build the endpoint from it (**Use a custom endpoint** overrides it); MinIO and Other S3-compatible ask for every field. Each provider names the page where its keys are created and the permission they need (Amazon S3 also shows the IAM policy to copy). R2 keys have a fixed shape (a 32-character access key ID and a 64-character secret, digits and a to f), so a key that is cut short, has a space or line break, or is the wrong value is explained under its field before anything is sent.
- **Test connection** runs the same checks as saving without saving anything: the endpoint is allowed and answers, the credentials are accepted, the bucket is found, a test object is written, read, listed and deleted, a multipart upload and a signed link work, and browsers may upload (CORS). Each check is listed with ✓ or ✗ and, on failure, the fix in the provider's words (for example "Access denied: give the R2 API token Object Read & Write on kite-raw"); when only CORS fails, the rule with this site's origin is shown with a **Copy** button. When every check passes, the list folds into one line ("All 12 checks passed · Checked 14:05") with **Show details**. **Check and add** still checks again before saving. Each test is written to the audit log as `storage.store_tested`, and an admin may run five a minute. When you edit a store, a blank key pair keeps the saved keys only while the endpoint, bucket, region, addressing and provider stay the same; change any of them and the dialog asks for the access key ID and secret again, so a saved secret never signs requests to another host.
- **CORS.** Drive can only be routed to a store whose CORS rule lets the Kite origin `PUT` parts and read their `ETag`. **Apply CORS** sets the rule on providers whose own keys may (S3, R2, Wasabi, MinIO); for the others the dialog shows the rule to add in the provider's console, with a **Copy** button. Mail and backups do not need CORS.
- **Switching and migrating.** **Switch** is available once another store is picked for the class (its tooltip says so). Switching a class sends new objects to the chosen store within 30 seconds; existing objects stay readable from the old one. Tick **Copy existing** to start a migration, which copies and verifies every object on the `kite-outbound` queue and shows its progress. Then choose **Finish and keep old copies** or **Delete from** the old store (behind a typed confirmation); a completed migration left alone finishes by itself after seven days and keeps the old copies. A migration that stops as failed after five consecutive batch failures needs **Retry** after the cause is fixed; it does not finish automatically. Providers may charge for the requests and for data leaving the old store.
- **Preview deployments** share the database, and therefore this setting, with production.

The Worker can only reach public `https` endpoints. Store changes, switches and deletions are written to the audit log.

### Cold storage (optional)

Below the stores, **Cold storage** sets one age rule per class (Mail, Drive, Backups): move objects older than a
chosen number of days, and at least a chosen size, to cheaper storage. **R2 Infrequent Access** rewrites an
object in place on the default Cloudflare R2 store (unavailable on the Node runtime, which has no storage
classes); a configured S3-compatible store copies the object there, verifies it and deletes the original once
confirmed. Opening, downloading and searching a moved message or file need no extra step: Kite finds it wherever
it last recorded it. The card explains the trade-off: Infrequent Access bills every read and keeps an object at
least 30 days, so it rarely pays off for mail that is read again soon; a second store has no minimum but adds a
copy and its own read cost. **Run now** starts a sweep immediately instead of waiting for the daily job; a sweep
already running is shown instead of a second one starting. A store a rule still targets, or that still holds
objects an earlier sweep moved there, cannot be deleted until the rule points elsewhere or the objects are moved
again. A rule cannot archive into a store a migration is still moving a class away from, or whose old copies a
migration has not deleted yet (**Delete from** the old store first, or pick another target), and **Delete from** is
refused while a turned-on rule, or a sweep still running, archives into that store.

## Email assistant and MCP

The assistant uses the Workers AI `AI` binding and a separate `kite-agent` queue. The Deploy to Cloudflare button creates the queue; for a manual deploy, create it before deploying. The five-minute cron recovers pending auto-draft work; the 02:00 UTC cron still runs backups.

In the inbox, open **Assistant → Settings** for a mailbox, select its reviewer, and enable the assistant. Auto-drafting is a separate opt-in. It skips spam, automated mail, and mailboxes with out-of-office replies enabled. Generated replies appear as ordinary drafts assigned to the reviewer. The reviewer must open the draft and confirm the exact content before delivery.

The assistant panel no longer exposes MCP key management. External MCP clients can still connect to `https://<your-kite-origin>/mcp` with a mailbox-scoped Bearer key created through the authenticated `/api/agent/mcp-keys` endpoint. Keys can be listed and revoked through that endpoint; a new key is shown only once. The server uses Streamable HTTP and accepts clients that can set a Bearer header. Its `request_send` tool returns a Kite review URL; the MCP key cannot confirm or deliver messages directly. MCP does not require Workers AI for read and draft tools.

## Search by meaning (optional)

Off by default; the primary admin turns it on in **Admin → Agent → Search by meaning** once it is deployed. It needs a Vectorize index that **must exist before the release that binds it is deployed** (`docs/specs/semantic-search.md` section 10) — a Worker whose configuration names a binding to an index that does not exist fails to deploy. Run once, with Wrangler logged in to this install's Cloudflare account, before deploying a Kite release that includes this feature:

```bash
npx wrangler vectorize create kite-messages --dimensions=1024 --metric=cosine
npx wrangler vectorize create-metadata-index kite-messages --property-name=mailboxId --type=string
npx wrangler vectorize info kite-messages    # check: 1024 dimensions, cosine
```

The metadata index must exist before the first vector is inserted, which is why both commands run before the deploy. This includes production and every Preview (they share the production database and the binding). An install that never turns the feature on still needs the index to exist once the binding is in the Worker's configuration; it stays empty until then. These are operator commands: never run `wrangler vectorize` (or any `wrangler ... --remote` command) from a Mission.

Vectorize bills stored and queried vector dimensions separately from Workers AI embedding calls; neither is covered by the AI spend caps in Admin → Agent. Check current Vectorize pricing before a large backfill. Restoring a backup into a different database does not recreate its vectors: orphaned ones can be found and removed with **Clear stale vectors** in Admin → Agent → Search by meaning on the Node/Docker runtime, but Vectorize has no way to list every vector it holds, so that action is unsupported on Workers; to clear Workers orphans, turn the feature off in Admin → Agent → Search by meaning first (this deletes every vector Kite still tracks and every `message_embeddings` row), then delete the index with `wrangler vectorize delete kite-messages`, run the two create commands above, and turn the feature on again, which embeds all mail again (**Rebuild index** alone would not: it keeps each row's content hash, so it treats mail as already indexed and never restores vectors an index no longer holds).

Off Workers, the Node/Docker runtime needs no Vectorize index: it searches a local file (`data/vectors.sqlite`) instead, and the embedding provider is either the Workers AI REST API (`CF_ACCOUNT_ID` and `CF_TOKEN`) or an OpenAI-compatible endpoint serving `bge-m3`, configured in Admin.

## Updating Kite

Deploy a new version the same way you deployed the first one: push to the repository connected to Cloudflare's Git integration, or run `npm run deploy`. Kite does not check for or pull updates by itself.

Once the new version is live, everyone signed in with Kite open is told, the next time they return to the tab or within five minutes. Above a message list the notice is a slim bar ("Kite was updated", or "Kite 2026.11.01.0 is ready" when the release changed) with **Reload** and **Dismiss**; it covers no mail. Opening it shows what's new in the reader like an opened message, with **Reload** and **Dismiss** under the notes. It is not a message: it is not counted, selected or moved, and `j`/`k` skip it. Pages without a list show "Kite was updated. Reload to get the latest version." as a notice in the corner instead. The tab compares only the version its own server reports (`GET /api/version`, signed-in users only): the Worker's deployment id from the `CF_VERSION_METADATA` binding, or on the self-hosted runtime the build's version, commit and build time. The tab names its own build in that request (`?have=`), and only a server running a different build adds its release and the release notes the tab has not had yet, from the changelog it was built with. Nothing outside your install is asked. When the server reports no version, the notice never appears. **Reload** sends the kite off first: the logo lifts off the page and flies up and to the right out of view while the page fades, and the new version loads right after (within about a second); a browser set to reduced motion reloads at once. While the new version loads, the loading screen shows the kite flying back in and floating on its string above the progress bar (standing still, with "Updating Kite…", under reduced motion); an ordinary reload keeps the plain loading screen. Under the bar, every start lists its five steps (loading Kite and its version, signing you in, checking the database, loading your mail, ready) and fills them in with that start's facts as the app learns them: the account's name, "Up to date" or the number of database updates waiting, the number of mailboxes and unread messages, and how long the start took. The screen asks for nothing itself; it reads what the app loads anyway.

A reload that lands while a deployment is still settling can get a page whose files answer 404 or stop arriving. Kite recovers from both before the app has started. A missing file reloads the page at once, at most four times within two minutes. When the loading screen has been up for 8 seconds of visible time and the app has not started, Kite reloads by itself: right away when nothing is loading any more, and otherwise only after 20 seconds without any file arriving (10 seconds once it has reloaded for this reason), so a slow load that keeps moving is never cut short (60 seconds at most). After two such reloads, or once the four are used up, it shows "Kite couldn't load" with a **Reload** button instead of its loading screen. When the sign-in check at start fails, it is tried three times; when it times out (6 seconds, then 4), twice. Then the page shows "Kite couldn't check your sign-in" with **Try again** and **Continue anyway**, and the check runs again when the user returns to the tab or comes back online.

Once the app has started, a loading screen that is still up after 15 seconds of visible time (counted from when the screen first appeared, so a tab opened in the background does not count) says "Startup is taking longer than expected." with **Reload Kite**. When the screen is still up after 30 seconds of visible time and either offers no way out of its own or keeps being mounted again (which takes **Reload Kite** away each time), "Kite couldn't load" with **Reload** appears on top; a sign-in failure followed by **Try again** starts that count over. Both have a folded **Details** section for bug reports: how far the start got, the visible time, how often the screen was mounted, the requests still open, the slowest files and any frame that blocked the page for more than a second (Chromium browsers name the script), with **Copy details** to copy them as JSON (where the browser has no clipboard access, as on plain http, it selects the text for you to copy). They hold paths without query strings and without the token of a Drive or shared-file link, times and counts, never message content or addresses. Kite keeps that record in the tab's session storage, so when a page freezes, the next load of the tab logs "previous load froze at phase … (step …) after … ms" in the browser console, names it first in Details and reports it to the server, which logs `boot.previous_load_froze` with the phase, the part of the app that was rendering last (`sidebar`, `page`, `message-list`, `reading-pane`, `composer`), the build, whether that load followed **Reload** in the "Kite was updated" notice, and the browser's user agent. A page whose main thread stops runs no timer, so neither of those can appear then; the loading screen instead fades in "Kite stopped responding. Reload this page to start again." by CSS alone once the page has given no sign of life for 10 seconds, and reloading the page is the way out. A start can also stop moving while the page stays alive (a request that outlives its own timeout, a render that never finishes, a page the browser no longer paints): the page then keeps its timers, so the notice never shows, while its loading screen shows nothing new, not even **Reload Kite**. Kite watches for that from a script that does not depend on the app: when the loading screen stays on the same step for too long (15 seconds while signing you in, longer than the session check's own timeouts and retry), it first asks that step to try again (the session check sends a new request), then reloads the tab once; when the browser paints no frame of a visible loading screen for 10 seconds, it reloads at once. A file of the app still on its way does not count as a stall (only one that has gone quiet for 20 seconds does), and open **Details** or a **Copy details** in the last 30 seconds hold the reload back. A start that stalls again before one has gone through gets "Kite couldn't load" with **Reload**, even while **Reload Kite** shows. The next load logs "previous load stalled at phase … (step …)" and reports it, which the server logs as `boot.startup_stalled` with the reason (`no-progress` or `no-frames`), the requests still open (paths without ids) and whether the tab was reloaded. Where the browser supports it, Kite's service worker (`/kite-sw.js`, which has no fetch handler and is registered for every signed-in tab once the loading screen starts) also watches the loading screen from outside the page: when a visible tab gives no sign of life for 10 seconds, it reloads the tab itself, once per failed start, and the server logs `boot.auto_reloaded_after_freeze` with the same facts; a tab that freezes again before one of its starts has gone through is left on the notice and logged as `boot.freeze_not_reloaded`. A hidden tab is never reloaded, nor one whose loading screen has gone. The first load in a browser is not watched yet, and Safari before WindowClient.navigate() support only gets the log. Chromium browsers carry out a navigation into a page whose script never stops only when that script ends, so there the reload lands as soon as the page comes free instead of leaving it stuck.

Cloudflare's Speed Brain (in the dashboard under **Speed** → **Optimization** → **Content Optimization**) adds a `Speculation-Rules` header that lets browsers prefetch a page when a link is pressed. Kite does not need it: moving between its pages happens inside the app, so a prefetched page is rarely used, and every prefetch renders a whole page on the Worker. Turning it off for Kite's hostname is safe.

Deployment and database migration are separate. After Cloudflare deploys a new version, open or refresh the **Admin overview**. The database card, first on the page, lists every pending migration by file name and states that before applying them Kite saves a safety backup of the database when there is data to save (it is listed on the Backups page). Select **Update database** to apply them through the Worker's D1 binding. Only the primary admin can apply them; other admins see the same card with the number of waiting updates and the primary admin's name and address, so they know whom to ask. The same runner initializes a new database during setup.

While migrations are pending, everyone who opens the mailbox sees a compact **Database update** card (`src/components/migration-notice-card.tsx`; it never scrolls or cuts a word off, in the sidebar, over the page on phones or in the empty reading pane): it names the number of waiting updates and tells them to ask an administrator; other admins are told the primary admin's name and address instead. **Details** lists the waiting updates in words and warns that new email may not appear and that some pages may fail until they are applied. The primary admin also gets **Update now** there, which runs the same update as the database card (a safety backup first, then each migration in one D1 batch) and shows a thin progress line instead of steps, and a link to the Admin overview; a failed run shows its error with **Retry**. The check behind the banner reads only `d1_migrations`, so it works while the schema is behind; any signed-in user can call `GET /api/migrations/pending`, which answers `{ "pending": 1 }` and includes the migration file names only for the primary admin, and the primary admin (`appliedBy: { name, email }`) only for other admins.

Set `AUTO_APPLY_MIGRATIONS=1` (or `true`) to apply pending migrations without opening the Admin overview. Kite then applies them the first time it notices them, from the banner's status check or from the start of queue processing, with the same safety backup; it does each run once per Worker instance and never alongside another run in the same instance, and a failed run is retried by the next check. Two instances racing is safe: each migration is recorded in the same batch that applies it. The setting is an environment variable rather than a saved setting on purpose: a saved setting would live in the database whose schema is exactly what is out of date, so a column added for it could not be read until the migration that adds it had run. It is off by default, and it does nothing in the self-hosted Node runtime, which applies migrations at start-up.

A message sent from a draft and a forward draft share the stored attachment files of the row they came from instead of copying them, and deletes remove a file only once no message names it. Releases from before that change delete files unconditionally, so **do not roll back past it**: see [Rolling back past attachment sharing](runbooks/recovery.md#rolling-back-past-attachment-sharing). The Worker variable `ATTACHMENT_SHARING=off` stops new sharing; it is on by default.

Files in received and imported mail are served from the stored raw message when Kite could verify their bytes there, so they take no storage of their own. Releases before 2026.10.31.3 cannot read those files: see [Rolling back past raw-backed attachments](runbooks/recovery.md#rolling-back-past-raw-backed-attachments). The Worker variable `ATTACHMENT_RAW_INDEX=off` makes new mail store a separate copy of each file again; it is on by default.

A failed inbound or queued message is retried (Cloudflare Queues `max_retries: 3`) rather than dropped. When migrations are still pending at that moment, Kite waits 60 seconds instead of 10 before the next attempt, so applying them in that window still delivers the mail. Mail that has exhausted its three attempts is lost: the raw message stays in R2, but nothing re-enqueues it, which is the reason the banner is shown everywhere rather than only to admins.

If the Cloudflare dashboard has a custom deploy command containing `wrangler d1 migrations apply DB --remote`, remove that part and use `npm run deploy`.

Each migration and its `d1_migrations` history entry run in one D1 batch. If a migration fails, its changes are rolled back, the failed filename is shown, and it can be retried after the problem is corrected. Wrangler remains available as a manual recovery tool.

New application releases must remain compatible with the previous schema until an administrator applies their migrations. Prefer additive changes, keep old columns during the transition, and avoid making authentication or the admin settings page depend immediately on a newly added column. Plan a maintenance window for an incompatible schema change.

When adding a schema change, create a new uniquely named SQL file in `drizzle/migrations` and do not edit an applied migration. Build and development commands generate the Worker migration bundle from those files. `npm run db:bundle` can generate it explicitly.

## Try a branch before it goes live

A [Worker Preview](https://developers.cloudflare.com/workers/previews/) runs a branch's code on its own address, such as `<branch>-kite.<subdomain>.workers.dev`, while production keeps running `main`. The `previews` block in `wrangler.jsonc` points Previews at the production database, R2 bucket and queues, so you sign in with your usual account and see your real domains, mailboxes and mail.

One-time setup in the Cloudflare dashboard, under **Workers & Pages → kite → Settings**:

1. **Builds**: in the **Set up Worker Previews** banner, select **Set up** and then **Switch to Worker Previews**. This cannot be undone. Under **Branch control**, keep **Enable Preview Builds** on, and make sure the build command is `npm run build` so the Preview command finds the built Worker.
2. **Variables and secrets**: choose **Previews Base** and import the variables from production. Secrets are not copied, so add them again with the same values. `APP_ENCRYPTION_KEY` must match production exactly, or the Preview cannot read stored provider keys. Add `CF_TOKEN`, and `TURNSTILE_SECRET_KEY`, `AI_API_KEY` or `URLHAUS_AUTH_KEY` if production has them.

After that, every push to a branch other than `main` builds a Preview, and the Preview URL appears under the Worker's deployments. You can also run `npx wrangler preview` from a branch on your own machine.

A Preview works on production data, so treat it as production:

- Mail you send, delete or move there really is sent, deleted or moved. Work the Preview queues, such as scheduled sends, imports and webhook retries, runs on the production Worker.
- Never select **Update database** in a Preview. A branch with new migrations would apply them to the production database. Test those with a copy of the database instead.
- Incoming mail, cron jobs and queue processing stay on production. The Preview has its own realtime connection, so new mail appears after a refresh rather than live.
- The Preview URL is public, behind the normal Kite sign-in. Protect it with [Cloudflare Access](https://developers.cloudflare.com/workers/configuration/cloudflare-access/) if you want a second gate. If production uses Turnstile, add the `workers.dev` hostname to the widget's allowed hostnames. If `APP_URL` is set for Previews, MCP clients can only connect to that address.
