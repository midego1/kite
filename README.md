<div align="center">

<img src="/public/kite.svg" alt="" width="72" />

# Kite

**A self-hosted email inbox for your own domains, running in your own Cloudflare account.**<br>
Shared mailboxes, calendar, Drive and an AI assistant that asks first. Open source, every feature free.

[![Status: early beta](https://img.shields.io/badge/status-early%20beta-f59e0b)](#known-limitations)
[![License: AGPL-3.0](https://img.shields.io/badge/license-AGPL--3.0-4f46e5)](LICENSE)

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/midego1/kite)

[Features](#features) · [Deploy](#deploy) · [Privacy and security](#privacy-and-security) · [Known limitations](#known-limitations) · [Documentation](#documentation)

The pictures and clips below show the new inbox design, a preview you switch on under **Settings → Appearance**; the classic design is still the default.

<a href="docs/assets/readme/clip-tabs-light.webp"><picture><source media="(prefers-reduced-motion: reduce) and (prefers-color-scheme: dark)" srcset="docs/assets/readme/clip-tabs-dark-still.webp"><source media="(prefers-reduced-motion: reduce)" srcset="docs/assets/readme/clip-tabs-light-still.webp"><source media="(prefers-color-scheme: dark)" srcset="docs/assets/readme/clip-tabs-dark.webp"><img src="docs/assets/readme/clip-tabs-light.webp" width="900" alt="Clip: choosing a mailbox tab above the inbox shows only that mailbox, and opening an email shows it beside the list"></picture></a>

[Download the full tour (MP4, 1.9 MB)](docs/assets/readme/tour.mp4?raw=true)

</div>

Kite receives mail through Cloudflare Email Routing and sends through Cloudflare, **Resend** or **Amazon SES**, per domain.

> **Status: early beta.** Kite is young. It works, it is tested, and a handful of things are still rough or missing (see [Known limitations](#known-limitations)). Please try it and [tell us where it breaks](https://github.com/midego1/kite/issues/new/choose).

> **Based on [Mailflare](https://github.com/hieunc229/mailflare) by hieunc229.** Kite is an independent fork under the same AGPL-3.0 license. The foundation is theirs, and the original copyright notices and credits are kept in [NOTICE](NOTICE) and [Credits](#credits). See [How this version differs](#how-this-version-differs).

## Features

<p align="center">
	<a href="docs/assets/readme/inbox-light.webp"><picture><source media="(prefers-color-scheme: dark)" srcset="docs/assets/readme/inbox-dark.webp"><img src="docs/assets/readme/inbox-light.webp" width="900" alt="The inbox with a tab for every mailbox above the list and a conversation open in the reader"></picture></a>
	<br>
	<b>One inbox for every mailbox</b><br>
	Personal and shared mailboxes on all your domains in one list, with a tab for each and every reply sent from the mailbox the mail arrived in.<br>
	Mail to <code>name+anything@</code> reaches <code>name@</code>. See <a href="docs/all-mailboxes.md">All mailboxes</a>.
</p>

<p align="center">
	<a href="docs/assets/readme/clip-undo-send-light.webp"><picture><source media="(prefers-reduced-motion: reduce) and (prefers-color-scheme: dark)" srcset="docs/assets/readme/clip-undo-send-dark-still.webp"><source media="(prefers-reduced-motion: reduce)" srcset="docs/assets/readme/clip-undo-send-light-still.webp"><source media="(prefers-color-scheme: dark)" srcset="docs/assets/readme/clip-undo-send-dark.webp"><img src="docs/assets/readme/clip-undo-send-light.webp" width="900" alt="Clip: writing a reply under an email, sending it, and taking it back with Undo while the bar counts down"></picture></a>
	<br>
	<b>Reply, and change your mind</b><br>
	Answer under the email you are reading. Choose 5 to 30 seconds under <b>Settings → Composing</b> and every send can be undone for that long.
</p>

<p align="center">
	<a href="docs/assets/readme/clip-keyboard-light.webp"><picture><source media="(prefers-reduced-motion: reduce) and (prefers-color-scheme: dark)" srcset="docs/assets/readme/clip-keyboard-dark-still.webp"><source media="(prefers-reduced-motion: reduce)" srcset="docs/assets/readme/clip-keyboard-light-still.webp"><source media="(prefers-color-scheme: dark)" srcset="docs/assets/readme/clip-keyboard-dark.webp"><img src="docs/assets/readme/clip-keyboard-light.webp" width="900" alt="Clip: moving through the inbox with the keyboard, searching for a sender, and opening the calendar from the command palette"></picture></a>
	<br>
	<b>Everything on a keystroke</b><br>
	Gmail-style keys and search, and the next message opens when you archive or trash one.<br>
	Ctrl or Cmd+K finds mail, contacts, pages, settings and the actions for the open email.
</p>

<p align="center">
	<a href="docs/assets/readme/clip-for-you-light.webp"><picture><source media="(prefers-reduced-motion: reduce) and (prefers-color-scheme: dark)" srcset="docs/assets/readme/clip-for-you-dark-still.webp"><source media="(prefers-reduced-motion: reduce)" srcset="docs/assets/readme/clip-for-you-light-still.webp"><source media="(prefers-color-scheme: dark)" srcset="docs/assets/readme/clip-for-you-dark.webp"><img src="docs/assets/readme/clip-for-you-light.webp" width="900" alt="Clip: the For you card listing suggestions, a preview of one opening beside it, and a suggested reply opening as a draft"></picture></a>
	<br>
	<b>Suggestions, not surprises</b><br>
	With automatic reading on (it is off by default), <b>For you</b> collects drafted replies, invitations to answer and phishing warnings.<br>
	A suggested reply opens as a draft: nothing is sent until you send it. See <a href="docs/assistant.md">Assistant</a>.
</p>

<table align="left"><tr><td width="408">
<a href="docs/assets/readme/conversation-light.webp"><picture><source media="(prefers-color-scheme: dark)" srcset="docs/assets/readme/conversation-dark.webp"><img src="docs/assets/readme/conversation-light.webp" width="380" alt="A conversation open across the page, with an internal note above the newest message"></picture></a><br>
<b>Conversations and notes</b><br>
A conversation reads as one page, with Reply, Forward, Archive, Trash and Snooze above it.<br>
Leave <a href="docs/conversation-notes.md">internal notes</a> for everyone who can open the mailbox.
</td></tr></table>
<table align="right"><tr><td width="408">
<a href="docs/assets/readme/side-by-side-light.webp"><picture><source media="(prefers-color-scheme: dark)" srcset="docs/assets/readme/side-by-side-dark.webp"><img src="docs/assets/readme/side-by-side-light.webp" width="380" alt="Side by side: one column of mail for each mailbox"></picture></a><br>
<b>Side by side</b><br>
Or give every mailbox a column of its own.<br>
Press <kbd>v</kbd> to switch between the list and the columns.
</td></tr></table>

<br clear="all">

<table align="left"><tr><td width="408">
<a href="docs/assets/readme/warning-light.webp"><picture><source media="(prefers-color-scheme: dark)" srcset="docs/assets/readme/warning-dark.webp"><img src="docs/assets/readme/warning-light.webp" width="380" alt="A message with a notice saying the sender could not be verified, listing the failed DMARC, SPF and DKIM checks"></picture></a><br>
<b>Warnings in plain words</b><br>
One notice above a message says what is wrong with it, such as failed sender checks.<br>
A local spam filter learns from you, and the <a href="docs/screener.md">Screener</a> can hold first-time senders until you decide.
</td></tr></table>
<table align="right"><tr><td width="408">
<a href="docs/assets/readme/assistant-light.webp"><picture><source media="(prefers-color-scheme: dark)" srcset="docs/assets/readme/assistant-dark.webp"><img src="docs/assets/readme/assistant-light.webp" width="380" alt="The Kite AI panel beside an email, with a draft reply waiting for approval"></picture></a><br>
<b>AI that asks before it sends</b><br>
Ask about your mail, get a draft reply, a summary or a translation, with Workers AI or your own provider.<br>
Nothing is sent until you approve it, and any mailbox can be set to <a href="docs/assistant.md#no-ai-for-this-mailbox">No AI</a>.
</td></tr></table>

<br clear="all">

<table align="left"><tr><td width="408">
<a href="docs/assets/readme/calendar-light.webp"><picture><source media="(prefers-color-scheme: dark)" srcset="docs/assets/readme/calendar-dark.webp"><img src="docs/assets/readme/calendar-light.webp" width="380" alt="The week view of the calendar"></picture></a><br>
<b>Calendar and booking pages</b><br>
Day, week and month views, repeating events and email invitations.<br>
Share a booking link, or subscribe to your calendar from another app.
</td></tr></table>
<table align="right"><tr><td width="408">
<a href="docs/assets/readme/drive-light.webp"><picture><source media="(prefers-color-scheme: dark)" srcset="docs/assets/readme/drive-dark.webp"><img src="docs/assets/readme/drive-light.webp" width="380" alt="Folders and files in Drive"></picture></a><br>
<b>Drive</b><br>
Files and folders next to your mail, with large uploads and <b>Save to Drive</b> on attachments.<br>
Share with people on your install, or by a public link with a password and expiry (<a href="docs/drive.md">Drive</a>).
</td></tr></table>

<br clear="all">

<table align="left"><tr><td width="408">
<a href="docs/assets/readme/accounts-light.webp"><picture><source media="(prefers-color-scheme: dark)" srcset="docs/assets/readme/accounts-dark.webp"><img src="docs/assets/readme/accounts-light.webp" width="380" alt="The Connected accounts settings with a Gmail and an iCloud account"></picture></a><br>
<b>Bring your other accounts</b><br>
Connect Gmail, iCloud, Outlook or an IMAP account: new mail arrives in Kite and you can answer as that address.<br>
Import the old mail too (<a href="docs/external-accounts.md">Connected accounts</a>; some providers need setup).
</td></tr></table>
<table align="right"><tr><td width="408">
<a href="docs/assets/readme/phone-light.webp"><picture><source media="(prefers-color-scheme: dark)" srcset="docs/assets/readme/phone-dark.webp"><img src="docs/assets/readme/phone-light.webp" width="380" alt="Two phone screens: the inbox, and an open email with its actions at the bottom"></picture></a><br>
<b>On your phone</b><br>
The same mail in the phone’s browser, with the main actions within reach of your thumb.<br>
There is no native app.
</td></tr></table>

<br clear="all">

<p align="center"><sub>All screenshots, clips and the tour show invented demo data; the AI answers and connected accounts are stand-ins.</sub></p>

### Everything else

<details>
<summary><b>The full list</b>: domains, organization, spam protection, Money Watch, modules, object storage and more</summary>

- **Domains**: Connect your Cloudflare domains and choose Cloudflare, Resend, or Amazon SES for each. A domain whose DNS is elsewhere can be added with **Skip DNS setup** and its records set by hand.
- **Mailboxes**: Create personal or shared mailboxes and give other people access to them.
- **All mailboxes**: Read and answer the mail of every mailbox you can open in one Inbox, with a label on each email, added-up counts and a filter to leave some mailboxes out. Replies go out from the mailbox the email arrived in, and read-only shared mail stays read-only. See [All mailboxes](docs/all-mailboxes.md).
- **Email**: Send and receive mail with attachments, rich text, signatures, and automatic replies. Mail to `name+anything@` reaches `name@` ([plus-addressing](docs/api.md#plus-addressing)).
- **Bounced addresses**: Addresses that bounced for good or reported your mail as spam are marked in the composer, and sending to one asks first ([bounced addresses](docs/api.md#bounced-addresses)).
- **Connected accounts**: Connect a mail account you keep elsewhere so that its new Inbox mail arrives in Kite, and answer from that address. See [Connected accounts](docs/external-accounts.md).
- **Conversation notes**: Leave internal notes on a conversation for everyone who can open the mailbox. They are never sent. See [Notes on conversations](docs/conversation-notes.md).
- **Passkeys**: Sign in with your device or a security key instead of your password. See [Passkeys](docs/passkeys.md).
- **New inbox design (preview)**: A glass look for the mail views, in light and dark, with your mailboxes as tabs over the list or side by side in columns, and two or three lines per email, that you switch on under Settings → Appearance. The classic look stays the default; the owner can have new accounts start with the new one under Admin → General.
- **Calendar**: Day, week and month views. Schedule repeating events with time zones and attendees, who receive email invitations. Subscribe to it from Google Calendar, Outlook or a phone with a private, read-only link; see [Subscribing from another calendar app](docs/api.md#subscribing-from-another-calendar-app).
- **Booking pages**: Share a public link so anyone can book a free time on your calendar.
- **Reading layout**: Read with the list beside or above the open email, or full width, in default, comfortable or compact density. The layout follows your account to your other devices, unless a browser keeps its own.
- **Dyslexia-friendly font**: Under Settings → Appearance, choose **Dyslexia-friendly (OpenDyslexic)** as the font for the whole app, the composer and plain-text emails, with a little more room between letters and words, and optionally for HTML emails too. The font is bundled with Kite and loaded only while chosen.
- **Safer sending**: Preview an email before it goes out, and undo a send for 5 to 30 seconds afterwards. Both are optional and off at first; turn them on under Settings → Composing.
- **Faster start (optional)**: Under Settings → Inbox, **Keep mail in this browser** stores your recent lists and opened conversations in that browser, so Kite shows them at once and then checks with the server. Off by default; see [what is kept](docs/privacy.md#mail-kept-in-the-browser-optional).
- **Print and PDF**: Print an email, or a whole conversation, from the command palette (Ctrl/Cmd+K, or **All commands** in the reader's ⋯ menu) or with Ctrl/Cmd+P, as a clean page with its headers, attachment names and body, in light colours and with remote images still hidden unless you showed them. **Download PDF** saves the same as a text PDF named after the subject; Print → Save as PDF keeps the layout and images.
- **Organization**: Keep your inbox tidy with search, folders (rename or delete one from its **⋯** menu in the sidebar; its messages move to Archive or the Inbox, never get lost), stars, snooze, archive, spam, and trash, with undo for archive and trash. After a bulk action you return to the message list with the selection cleared.
- **Spam and phishing protection**: A local spam filter that learns from you, plus phishing warnings for misleading links, failed sender checks and risky attachments. Mark a warning **Not phishing** to trust that sender, and manage trusted and muted senders in Settings. With a free abuse.ch key, risky mail is also checked against URLhaus and ThreatFox, and a **Test key** button on Admin → General shows whether the key works. See [Spam protection](docs/spam-protection.md).
- **Mailing lists**: A newsletter or list message shows a small notice with **Unsubscribe**; when the sender supports signed one-click unsubscribe, Kite leaves the list for you without opening any page. Hide the notice per list. See [Mailing lists](docs/mailing-lists.md).
- **Routing rules**: Store, forward, reject, or sort incoming mail automatically.
- **Screener**: Decide once whether you want mail from someone new. Their first messages wait in the Screener (or arrive in the Inbox marked as a new sender) until you approve or deny them; people you write to are approved automatically. On for new mailboxes, per mailbox. See [Screener](docs/screener.md).
- **Notifications**: Get live inbox updates and alerts when new mail arrives, and copy a one-time code straight from the notification.
- **Import, export, contacts**: Move mail in and out, manage contacts, and block unwanted senders.
- **Admin**: Manage users, permissions, API keys, webhooks, audit logs, and backups. Admin pages share the Settings layout, with the mail sidebar and one side menu that switches between Settings and Admin; there, the top-bar search field finds pages in both menus (on phones, the menu sheet has its own search), and audit logs are under Activity.
- **AI assistant**: Ask about your mail, have it draft and revise replies, and manage calendar events. It never sends on its own: you confirm each send in Kite.
- **Summaries, translation and search by meaning**: Summarize a conversation or translate an email when you ask; search by meaning is optional and off by default. See [Assistant](docs/assistant.md).
- **Automatic reading**: Let Kite read new mail and suggest replies, calendar answers, summaries, phishing warnings and subscriptions. Off by default, suggestions only, with spend caps and undo. See [Assistant: automatic reading](docs/assistant.md).
- **MCP access**: Connect AI clients over MCP, with separate permissions for each key.
- **Money Watch**: With automatic reading on, Kite spots subscriptions in receipts and invoices (including PDF invoices) and offers to track them on a card only the mailbox's reviewer sees. You can also add one by hand or from a message's menu. The Subscriptions page (`/finance`) lists them with monthly and yearly totals per currency, keeps each one's invoices, payments, credits and refunds, and opens the vendor's cancel page when the mail names one. A reminder arrives before a renewal or the end of a trial as a notification, a sidebar count and, with Calendar on, a calendar event. Every change can be undone. See [Modules](docs/modules.md).
- **Drive**: Keep files and folders next to your mail, at `/drive`. Upload large files (resumable), preview images, video, audio, PDF and text, and save an attachment from a message with **Save to Drive**. Share a file or folder with other people on the install as view or edit, or with a public link (`/d/<token>`) that can have a password and an expiry. Admins can set a storage limit per account, and the trash empties itself after a retention they choose. See [Drive](docs/drive.md).
- **Object storage**: By default files go to your R2 bucket. Under Admin → Storage the owner can add S3-compatible stores (Amazon S3, Backblaze B2, Wasabi, Hetzner, MinIO and others), choose separately for Mail, Drive and Backups where new files go, and copy existing files to another store. See [Object storage](docs/deployment.md#object-storage-optional).
- **Switchable modules**: Calendar, Booking pages, Email templates, Mail import, Money Watch and Drive are modules the owner can turn off for the whole install or per user, from the Modules admin page. What is off disappears from the menus, pages and APIs, and nothing is deleted. See [Modules](docs/modules.md).

</details>

## Why Kite

Kite is for developers, indie founders and small teams who already keep domains on Cloudflare and want a real inbox for `you@yourdomain` without paying per seat or running a mail server. It is also for self-hosters who want hackable email with an API.

- **No server to run.** It deploys with one button to Cloudflare Workers. Receiving through Email Routing is free, and sending uses the free tiers of Resend or Amazon SES, or Cloudflare's own sending on a paid Workers plan. A Docker and SQLite path exists if you would rather run it on a box ([Self-host with Docker](#self-host-with-docker)).
- **A real inbox, not just forwarding.** Shared mailboxes, search, folders, snooze, undo send, routing rules, a calendar with booking pages, Drive for files, JMAP, an API, webhooks and MCP.

**Not for you (yet) if** you need a native mobile app, an interface in a language other than English, Dutch, Japanese or draft Arabic, a standard IMAP/SMTP server for desktop mail clients, or a setup with no manual steps. Teams with strict compliance needs should evaluate Kite carefully first.

### Kite compared with the alternatives

Kite builds on Email Routing rather than replacing it: Cloudflare still delivers inbound mail and manages your DNS. Choose Email Routing alone if forwarding is enough, a hosted inbox if you value polish, mobile apps and support over control, and Mailflare if you want the upstream project. The feature-by-feature differences from Mailflare are under [How this version differs](#how-this-version-differs).

<details>
<summary><b>Comparison table</b>: Kite, Mailflare, Email Routing alone and hosted inboxes</summary>

| | **Kite** | **Mailflare** (the upstream project) | **Cloudflare Email Routing alone** | **Hosted inboxes** (Google Workspace, Fastmail, Proton, Zoho and others) |
| --- | --- | --- | --- | --- |
| What it is | A fork of Mailflare that runs in your Cloudflare account, developed independently | The original self-hosted inbox by hieunc229 | Forwards mail for your domain to an address or a Worker | A managed mailbox service |
| Inbox and webmail | Yes | Yes | No, forwarding only | Yes, mature, with mobile apps |
| Sending as your domain | Cloudflare, Resend or Amazon SES, per domain | Cloudflare, Resend or Amazon SES | No sending inbox | Yes |
| Where your mail lives | Your D1 database and R2 bucket, or an S3-compatible store for files (SQLite and local files with Docker) | Your Cloudflare account | Passes through, then lives wherever you forward it | The provider's servers |
| Price model | Free software, every feature included. You pay your own Cloudflare and provider usage | AGPL-3.0 core, with Pro and Team features behind a paid license key | Free | Per user per month |
| Interface languages | English, Dutch and Japanese, with Arabic as a draft; not every page yet ([translations](docs/translations.md)) | Lists 33 languages in its README | Not applicable | Usually many |
| Community and maturity | Young project, small community | The original, with a much larger community and its own project site | A Cloudflare product | Established products with support teams |
| You run it | Yes: you deploy, update and back it up | Yes | Nothing to run | Nothing to run |
| Deliverability help | Documentation only ([guide](docs/sending-and-deliverability.md)) | Documentation | Not applicable | The strongest of these: support, reputation management and spam filtering at scale |
| Best when | You want an inbox you control, with an API and no license keys | You want the original project or many more interface languages | You only need forwarding | You want polish, mobile apps and someone else on call |

</details>

## Deploy

You need a Cloudflare account with at least one domain whose DNS is on Cloudflare. Plan on about 10 minutes the first time. The steps in detail, with a troubleshooting table, are in the [deployment guide](docs/deployment.md).

1. **Create `CF_TOKEN`.** In the Cloudflare dashboard, open **Manage Account → Account API Tokens** and create a custom token (Cloudflare does not hand its deploy token to the app). Copy the secret, not the token ID, and no `Bearer`:
   - Zones you will connect (specified zones, or all zones): **DNS: Edit**, **Zone: Read**, **Zone Settings: Edit**, **Email Routing Rules: Edit**.
   - Account, only if Cloudflare will send mail: **Email Sending: Edit** (this also needs a paid Workers plan).
   - Account, for fast Drive uploads (direct to R2), which setup turns on by default: **Workers R2 Storage: Edit** and **Account API Tokens: Edit**. Setup uses them once to create an API token that can only read and write the `kite-raw` bucket and to set its CORS rule. **Account API Tokens: Edit** lets `CF_TOKEN` create tokens with any permission on your account, so a leaked `CF_TOKEN` could take it over: remove that permission after setup; the bucket token keeps working. Without them setup still finishes, and Admin → Storage shows "Direct uploads are off: set up (2 min)".
2. **Deploy the app.** Click **Deploy to Cloudflare**. Keep the app name `kite`: Email Routing rules and the Worker's self-binding use that name, and another name breaks receiving mail. Cloudflare creates the database, bucket and queues and asks for three secrets:
   - `CF_TOKEN`: the token from step 1.
   - `SETUP_TOKEN`: a long random string, for example from `openssl rand -hex 32`. It guards first-run setup.
   - `APP_ENCRYPTION_KEY`: another long random string. It encrypts the provider keys Kite stores. Keep a copy: losing or changing it makes them unreadable.
3. **Add `APP_URL`.** Under the Worker's **Settings → Variables and secrets**, add the variable `APP_URL` with the app's public HTTPS address, for example `https://kite.<your-subdomain>.workers.dev`. Password reset emails and receiving through Resend or Amazon SES need it. It cannot be asked at deploy time because the address does not exist yet; step 4 shows you the exact value.
4. **Finish setup.** Open `/setup?setup_token=<your SETUP_TOKEN>` on the deployed app. The first screen checks the install and tells you what is missing: a red item must be fixed (for example a `CF_TOKEN` Cloudflare rejects, which Kite proves with a live call, or an example `APP_ENCRYPTION_KEY`), an amber one is a recommendation (for example the `APP_URL` to add). Then create your admin account. Creating it also turns on direct Drive uploads to R2 (see step 1); if `CF_TOKEN` may not do that, Admin → Storage offers the two-minute fix.
5. **Connect a domain.** Add a domain from the same Cloudflare account and choose which service receives its mail. Kite sets up Email Routing, or guides you through Resend or Amazon SES. Then create your first mailbox. Add Resend or AWS credentials on the domain page when you need them. Before sending real mail, read [sending and deliverability](docs/sending-and-deliverability.md) for SPF, DKIM and DMARC. A "Get started" checklist then walks through the optional parts — inviting people, modules, phishing lookups, an AI provider, backups — with a link to each page; nothing on it is required, and dismissing it leaves a "Show it again" link on the admin overview.

If something goes wrong in the first ten minutes, start with the troubleshooting table in the [deployment guide](docs/deployment.md#first-10-minutes-when-something-goes-wrong) and [Troubleshooting](docs/troubleshooting.md), then ask in [Discussions](https://github.com/midego1/kite/discussions) (see [SUPPORT.md](SUPPORT.md)).

### Deploy with an AI coding agent

<details>
<summary><b>A prompt to paste into an agent</b> with terminal access, and the two tokens it needs</summary>

Paste the prompt below into an agent with terminal access. Give it your Cloudflare account ID and **two separate scoped API tokens** through the agent's secret input. Never put them in a public chat, repository, or committed file.

- **Deployment token** (Wrangler uses it as `CLOUDFLARE_API_TOKEN`): scope it to the target account with **Workers Scripts Edit** (or **Workers Admin** if you see Cloudflare's newer roles), **D1 Edit**, **Workers R2 Storage Edit**, **Queues Edit**, and **Account Settings Read**. Add **Workers Routes Edit** for the target zone only if the agent should attach a custom domain or route. See Cloudflare's [token permissions](https://developers.cloudflare.com/fundamentals/api/reference/permissions/) and [Workers roles](https://developers.cloudflare.com/workers/authorization/workers/).
- **Runtime token** (stored as the Worker secret `CF_TOKEN`): use the permissions in step 1 of [Deploy](#deploy), including **Workers R2 Storage: Edit** and **Account API Tokens: Edit** for direct uploads. It must cover the zones you will connect in Kite.

```text
Install Kite from https://github.com/midego1/kite in my Cloudflare account.
Ask me for my Cloudflare account ID, a scoped deployment API token, and a separate
runtime CF_TOKEN through a secret input. Generate a long random SETUP_TOKEN.
Generate a long random APP_ENCRYPTION_KEY for a new database; when reusing a
database that already holds a Kite install, ask me for the existing
APP_ENCRYPTION_KEY through a secret input, because a new key makes the provider
keys it stores unreadable. Never print, commit, or place these secrets in a command
argument or a tracked file. Use the deployment token only for Wrangler
authentication (CLOUDFLARE_API_TOKEN and CLOUDFLARE_ACCOUNT_ID).

Read README.md, docs/deployment.md, and wrangler.jsonc first. Keep the Worker name
exactly kite. In the selected account, create or reuse the D1 database kite,
R2 bucket kite-raw, and Queues kite-inbound, kite-outbound, and kite-agent.
Set the D1 database_id in the local Wrangler config without committing that
account-specific ID. Install dependencies,
run npm run deploy, and set CF_TOKEN, SETUP_TOKEN, and APP_ENCRYPTION_KEY as Worker
secrets. Then give me SETUP_TOKEN and a copy of APP_ENCRYPTION_KEY to keep safe:
I need the token to open /setup, and losing the key makes the provider keys Kite
stores unreadable. Do not run remote D1 migrations manually; the /setup flow
initializes the database.

Give me the deployed URL and any remaining Cloudflare account actions. I will
open /setup, create the first admin account, and connect my domain there.
```

See the [deployment guide](docs/deployment.md) for permissions, manual deployment, backups, and database migrations.

</details>

### Self-host with Docker

Kite also runs as one container on any server. It uses SQLite and local files instead of D1 and R2 (files can also go to an S3-compatible store).

- **Inbound mail**: a built-in SMTP listener, or a small Cloudflare relay Worker if you want to keep MX on Cloudflare.
- **Outbound mail**: any SMTP relay, Cloudflare Email Sending, Resend, or Amazon SES.

Copy `.env.docker.example` to `.env.docker` and set what you need for receiving and sending mail, as described in [docs/self-hosting.md](docs/self-hosting.md), then start the container:

```bash
cp .env.docker.example .env.docker
docker compose up -d --build
```

## Cost

**You can set up Kite, receive mail, and send mail for free.** Receiving with Cloudflare Email Routing is free. For sending, use the free tier of Resend or Amazon SES. Cloudflare's own email sending needs a paid Worker plan.

| Send with | Free tier | After that |
| --- | --- | --- |
| **Resend** | 3,000 emails a month (100 a day), 3 domains | From $20/month for 50,000 emails |
| **Amazon SES** | $200 AWS credit for new accounts (about 2 million emails). The free plan lasts 6 months and credits expire after 12. | $0.10 per 1,000 emails |
| **Cloudflare Email Sending** | None | Needs a [Paid Worker](https://developers.cloudflare.com/workers/platform/pricing/) plan ($5/month) |

Receiving costs:

- Cloudflare Email Routing: free.
- Resend: included in every plan.
- Amazon SES: $0.10 per 1,000 messages, plus small S3 and SNS charges.

New SES accounts start in a sandbox that only delivers to verified addresses. Request production access in the AWS console to lift this.

You choose the provider per domain and can switch anytime (see [Sending and receiving providers](docs/providers.md)). Prices change, so check [Resend](https://resend.com/pricing), [Amazon SES](https://aws.amazon.com/ses/pricing/), and [Cloudflare](https://developers.cloudflare.com/workers/platform/pricing/) first.

## Privacy and security

- **Your mail, your account.** Messages live in your own D1 database and files (attachments, Drive, backups) in your own R2 bucket, or in an S3-compatible store you choose. There is no update check or license check.
- **Usage statistics are on by default**, pseudonymous (counts as ranges, once a day) and easy to turn off at setup or in Admin; existing installs are told first, and reports start at the first nightly run at least an hour after the owner saw the notice ([what is sent](docs/privacy.md#usage-statistics)).
- **Email is treated as untrusted.** Message HTML is shown in a sandboxed frame with no scripts, and remote images stay blocked until you allow them.
- **Sign-in.** [Passkeys](docs/passkeys.md) and two-factor authentication. Sensitive changes, such as a new API key or recovery address, ask you to confirm it is you, and changing your password or two-factor setting removes your API keys, connected apps and other sessions.
- **Stored secrets.** With `APP_ENCRYPTION_KEY` set (a [deploy](#deploy) step), the provider keys Kite stores are encrypted with AES-GCM. Connected accounts cannot be saved without it.
- **AI on your terms.** The assistant never sends on its own, automatic reading is off by default, and an AI provider outside your Cloudflare account gets mail only after the owner allows it ([Assistant](docs/assistant.md#privacy)).
- **No published third-party security audit.** Report vulnerabilities privately, as described in [SECURITY.md](SECURITY.md). The full picture is in [Privacy and data handling](docs/privacy.md).

## Known limitations

Kite is **early beta**. It is tested, but it has not had the time in the field that older mail software has, and you run it, so you are responsible for updates, backups and your domains' reputation. What the code does and does not do today:

- **Few interface languages.** English, Dutch and Japanese, with Arabic as an opt-in draft; Settings, Admin, module pages and public pages are still English ([translations](docs/translations.md)). Mailflare ships many more languages.
- **Cloudflare is required for the default install.** Kite manages DNS only on Cloudflare, even when you send or receive through Resend or Amazon SES, so the domain's DNS should be there. You need an API token with several permissions, and the Worker must be named `kite`. For a domain whose DNS is elsewhere, **Skip DNS setup** adds it without checking or changing any record: you create the records yourself and mail does not arrive until you do. The Docker build can run without Cloudflare credentials, but then you add DNS records by hand.
- **Cloudflare's own sending has limits.** It needs a paid Workers plan; messages are capped at 5 MiB including attachments (Kite sends larger files as download links), 50 recipients, with daily quotas that start low on new accounts, and Cloudflare describes it as intended for transactional mail. See [sending and deliverability](docs/sending-and-deliverability.md#provider-limits). Use Resend or Amazon SES for heavier sending. New Amazon SES accounts start in a sandbox that only delivers to verified addresses.
- **A per-user sending allowance.** By default 100 messages an hour and 500 a day per user, so a stolen session or key cannot send unlimited mail. It is configurable with `SEND_LIMIT_PER_HOUR` and `SEND_LIMIT_PER_DAY`.
- **One service owns a domain's MX records.** Receiving through Cloudflare, Resend or Amazon SES is a per-domain choice, and Kite asks before it replaces existing MX records.
- **Resend and SES receiving are more limited than Cloudflare's.** Mail that a routing rule would reject is dropped rather than bounced, and forward rules are not applied. Inbound messages are capped at 25 MiB.
- **No IMAP or SMTP server for desktop clients.** Standard mail apps cannot connect. Kite offers a web app, [JMAP](docs/api.md), an API, webhooks and MCP. IMAP is used to import mail and to read [accounts you connect](docs/external-accounts.md).
- **No native mobile app.** The web interface has a mobile layout.
- **Updates and migrations are manual.** Nothing updates itself: you deploy a new version, then apply database migrations from the Admin overview (or set `AUTO_APPLY_MIGRATIONS=1` to apply them automatically).
- **No Wrangler D1 export.** `wrangler d1 export` does not work because of the search index; use the in-app backups.
- **No published third-party security audit.** The security measures are listed under [How this version differs](#how-this-version-differs), and vulnerabilities are handled as described in [SECURITY.md](SECURITY.md).
- **The sign-in limit is per IP address and API keys are not rate limited.** See [known gaps](docs/sending-and-deliverability.md#known-gaps).

## How this version differs

This version started from [Mailflare by hieunc229](https://github.com/hieunc229/mailflare) and no longer syncs with it. The main differences:

| | Original Mailflare | This version |
| --- | --- | --- |
| **Features** | Pro and Team features need a paid license key | Every feature is free; access is set by roles and mailbox sharing |
| **Updates** | Checks for and pulls updates from the original repository | No update check or license check; a new version runs only after you deploy it. Apart from the services you configure, Kite contacts only Gravatar (contact avatars), Cloudflare's public DNS resolver (DNS checks) and, unless the owner turns usage statistics off at setup or in Admin (or `KITE_TELEMETRY=0` is set), the Kite project's statistics collector (`kite-telemetry.midego.net`) once a day with pseudonymous usage ranges; see [Privacy](docs/privacy.md) |
| **Email display** | Email HTML inserted directly into the page | Sandboxed frame with no scripts; remote images blocked until you allow them |
| **Sessions and requests** | Session token also kept in `localStorage`; CSP allows inline scripts | Session only in an `HttpOnly` cookie, central CSRF checks, nonce-based CSP |
| **Stored secrets** | Provider keys stored as plain text | Provider keys and IMAP passwords encrypted with AES-GCM (`APP_ENCRYPTION_KEY`) |
| **Sending** | Sends immediately | Optional preview before sending and optional undo send |
| **Reading** | Optional two-column view | Sidebar, list and reading pane as resizable panes that remember their sizes; reading pane beside or below the list, or full width; density options; a right-to-left interface, chosen in Settings or the command palette; Gmail-style keys (`j`/`k`, `e`, `#`, `r`/`a`/`f`), Shift-click and Cmd/Ctrl-click to select a range or single emails (middle-click opens a new tab), and a Cmd+K palette that searches mail, contacts, pages, actions and settings by category; one pane at a time on phones |
| **Backups** | Whole database built in memory as one JSON document | Streamed to object storage in parts, so large mailboxes back up within Worker limits; automatic backup before every migration and restore |
| **Restore** | Deletes the current data, then inserts the backup | Validated first, then read from storage in pages and written in batches, so backups larger than Worker memory restore; a failed restore rolls back to the automatic safety backup |
| **MCP** | Every tool listed for every key, fixed version `0.1.0` | Only the tools a key's scopes allow; reports the real app version |
| **Quality** | Unit tests, no CI or browser tests | Strict TypeScript, lint, over 5,000 unit tests and over 1,400 browser tests on every pull request and push to `main` |

### Performance

Measured on a production build in a plain Chrome profile:

| | Before | Now |
| --- | --- | --- |
| Opening a folder for the first time | ~340 ms with an empty page and loading bar | ~35–50 ms |
| Returning to a folder you already opened | Empty list, then the messages | Messages on the first frame (~20–35 ms) |
| Dragging the divider between list and email | Divider trails the mouse by ~90 px | Follows the mouse exactly |
| Backing up a 53 MB database | Fails: Worker exceeds its 128 MB memory limit | Completes |

Other changes behind those numbers:

- Database indexes for the common list, thread and search queries, and cursor-based paging instead of `OFFSET`.
- Large `IN (...)` lookups split into chunks that stay under D1's parameter limit.
- One shared, cached session lookup instead of one per component.
- Links prefetch on hover, and the assistant panel and composer load only when you open them.
- A daily cleanup job prunes expired sessions, old webhook deliveries and other short-lived rows.
- IMAP imports run as background jobs with bulk fetching and a buffer that does not slow down on large messages.

## How it works

Kite runs in your Cloudflare account. By default, Cloudflare Email Routing delivers incoming mail to the app, and Cloudflare's email service sends outgoing mail. Each domain can also receive or send through Resend or Amazon SES. Cloudflare still manages the DNS.

Your mail stays in your own D1 database. Raw messages, attachments, Drive files and backups stay in your own R2 bucket, or in an S3-compatible store you route them to, whichever provider you use. See [Sending and receiving providers](docs/providers.md) and [Object storage](docs/deployment.md#object-storage-optional).

## Local development

Kite uses calendar versions, `YYYY.MM.DD.N`: the UTC date a release was prepared, then a counter for releases prepared that day, starting at 0. **Settings → Help & about** and the database card show the version from `VERSION` with the short Git revision, for example `2026.10.09.0 (985434d)`; a build between releases shows the last release with its own revision. The revision comes from Cloudflare/GitHub build metadata or the local Git checkout, and displays `unknown` when neither is available. **Settings → Help & about** also shows when the build was made and opens the release notes bundled with it. See [Releasing](docs/releasing.md).

```bash
cp .dev.vars.example .dev.vars
npm install
npm run db:migrate:local
npm run dev
```

Add your Cloudflare credentials to `.dev.vars`, then open [http://localhost:3000](http://localhost:3000). To load sample data, run `npm run db:seed` while the dev server is running. `npm run db:migrate:local` applies every migration in `drizzle/migrations`. On a deployed install, new migrations are applied from the migrations banner or the database card on the Admin overview after each deploy.

The Cloudflare app uses vinext and the Cloudflare Vite plugin, with local D1, R2, Queues, and Durable Objects. Remote bindings are off by default. To use Workers AI locally, log in with Wrangler, set `CLOUDFLARE_ACCOUNT_ID`, and run `CLOUDFLARE_REMOTE_BINDINGS=true npm run dev`.

- `npm run build`: build the full Worker.
- `npm run start`: preview that build locally.
- `npm run deploy`: build and deploy.
- `npm run test`: run the unit tests (`node --test tests/*.test.mjs`) and the relay handler tests.
- `npm run check`: type-check, lint and run the unit tests.
- `npm run check:mission`: everything CI runs, including coverage, quality and docs checks and the browser tests.
- `npm run test:e2e`: run the Playwright browser tests against an isolated local database (its own dev server on port 3200). Run one file with `npx playwright test e2e/<file>.spec.ts`; Money Watch is covered by `e2e/28-finance*.spec.ts`.

The Node/Docker runtime still uses Next.js with `build:node`, `start:node`, and `dev:node`.

### Screenshots and the tour

The images in this README are in `docs/assets/readme/` and are made by scripts, against the same isolated, seeded server the browser tests use, with invented demo data (`scripts/screenshots/demo-data.ts` and `demo-hero-data.ts`):

- `npm run screenshots -- readme.capture` takes the screenshots in light and dark (`scripts/screenshots/readme.capture.ts`), in a 1440x900 window at 2x (phone screens at 3x), saved as WebP 1600 px wide. The assistant's chat and the connected accounts come from fixed demo data (`demo-mocks.ts`, `demo-hero-data.ts`).
- `npm run demo:clips` records the short clips (`scripts/screenshots/clips.capture.ts`), each in light and in dark. They are animated WebP because GitHub does not play a video file from the repository in a README; each has a still for readers who ask for reduced motion. `npm run demo:clips -- undo-send` records only the named clip; the demo data is the same on every new server, so it matches the others.
- `npm run demo:record` records the full tour, `tour.mp4` (`scripts/screenshots/demo.capture.ts`).

The clips and the tour share `demo-director.ts` (pointer, typing, captions) and `screencast.ts`, which captures sharp frames and leaves out the waits for the app; `encode-demo.mjs` writes the files. It refuses a clip over 3 MB, and a recording in which an opened email or preview still changes after it appears (an empty reader, or a font that arrives late). Recording needs ffmpeg 5 or newer on the path or in `FFMPEG_PATH` (for example the binary of the `ffmpeg-static` npm package).

- `npm run social:preview` renders the 1280x640 repository social preview (`docs/assets/social-preview.png`) and the smaller copy the app serves for link previews (`public/social-preview.jpg`). The card's inbox picture is `docs/assets/readme/inbox-light.webp`, so run it after the screenshots.

### Checks and CI

Use the development container or `npm run setup:mission` to prepare a development machine, and `npm run check:mission` to run everything CI runs: type checks, lint, unit and coverage gates, quality and docs checks, the relay integration test and the Playwright browser tests, including a security spec that checks every API route answers 401 or 403 without a session. See [Mission readiness](docs/mission-readiness.md) and [Contributing](CONTRIBUTING.md).

CI runs on every pull request and on pushes to `main`, with the browser tests split across 12 parallel jobs. GitHub workflows also run the security scans, record Workers Builds results as deployments, publish a GitHub release after each successful production deploy (a draft release can still be made by hand from a `v*` tag), run a weekly report-only ZAP scan and post an advisory report on every pull request.

## Built with

- **App**: Next.js App Router with React 19, running on Cloudflare Workers through [vinext](https://github.com/cloudflare/vinext) (Vite). The Docker build runs the same app on Node.
- **UI**: Tailwind CSS v4 with [shadcn/ui](https://ui.shadcn.com) components (Radix primitives, "new-york" style), Lucide icons and TanStack Query.
- **Data**: Drizzle ORM on Cloudflare D1 (SQLite in Docker), R2 (or an S3-compatible store) for messages, attachments, Drive files and backups, Queues for mail processing, and a Durable Object for live updates.
- **Tests**: `node:test` unit tests and Playwright browser tests (`npm run test:e2e`).

## Documentation

- [Deployment and configuration](docs/deployment.md)
- [Privacy and data handling](docs/privacy.md)
- [Self-hosting with Docker](docs/self-hosting.md)
- [All mailboxes: one inbox for every mailbox](docs/all-mailboxes.md)
- [Connected accounts: Gmail, Outlook, iCloud and IMAP](docs/external-accounts.md)
- [Sending and receiving providers (Cloudflare, Resend, Amazon SES)](docs/providers.md)
- [Sending and deliverability: who can send, abuse protection, SPF, DKIM and DMARC](docs/sending-and-deliverability.md)
- [Spam protection for incoming mail](docs/spam-protection.md)
- [Screener: approving new senders](docs/screener.md)
- [Mailing lists and unsubscribing](docs/mailing-lists.md)
- [Translations: interface languages and adding one](docs/translations.md)
- [API and integrations](docs/api.md), including the [calendar and booking APIs](docs/api.md#calendar-and-booking)
- [Email assistant and MCP](docs/email-assistant-and-mcp.md)
- [Modules: turning Calendar, Booking, templates, import, Money Watch and Drive off](docs/modules.md)
- [Drive: files, sharing and public links](docs/drive.md)
- [Passkeys: signing in without a password](docs/passkeys.md)
- [Notes on conversations: internal notes in shared mailboxes](docs/conversation-notes.md)
- [Object storage: S3-compatible stores for mail, Drive and backups](docs/deployment.md#object-storage-optional) and [how to operate it](docs/operations.md#object-storage)
- [Operations](docs/operations.md), including [after a deploy](docs/operations.md#after-a-deploy)
- [Troubleshooting](docs/troubleshooting.md)
- [Roadmap](ROADMAP.md) and [changelog](CHANGELOG.md)
- [Contributing](CONTRIBUTING.md), [getting help](SUPPORT.md) and [security policy](SECURITY.md)

## How this was built

Kite is developed with AI coding assistants as well as by hand. The repository contains the instruction files those tools read ([CLAUDE.md](CLAUDE.md) and [AGENTS.md](AGENTS.md)), and some commits are co-authored by AI agents (the history shows `factory-droid[bot]`, and two automated reviewers, [CodeRabbit](https://coderabbit.link/midego) (referral link) and [Greptile](https://www.greptile.com), comment on pull requests). Every change goes through the same gates, whoever wrote it: strict TypeScript, lint, unit tests and browser tests in CI, and a human review before anything is merged to `main`, which deploys production. AI-written code can still contain mistakes, so please report anything that looks wrong.

## Credits

Originally based on Mailflare by hieunc229 (https://github.com/hieunc229/mailflare), AGPL-3.0; substantially extended since. The original copyright notices are retained, and [NOTICE](NOTICE) lists the code adapted from upstream and third parties.

## License

Kite is licensed under the GNU Affero General Public License v3.0. See [LICENSE](LICENSE) and [NOTICE](NOTICE). Every feature is included; there are no paid plans or license keys. If you run a modified version for other people, the AGPL requires you to offer them its source; the app links to it under **Settings → Help & about**.
