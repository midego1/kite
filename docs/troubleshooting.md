# Troubleshooting

## Cloudflare error 9109: Invalid access token

The Deploy to Cloudflare flow can deploy the Worker, but its deployment token is not exposed to Kite at runtime. Create a separate Cloudflare API token and set it as `CF_TOKEN`.

Verify the token. The deployment guide creates an Account API token, which is checked under the account ID shown on the account's overview page:

```bash
curl "https://api.cloudflare.com/client/v4/accounts/<account-id>/tokens/verify" \
  -H "Authorization: Bearer <CF_TOKEN>"
```

A token created under My Profile → API Tokens is a user token; check it at `https://api.cloudflare.com/client/v4/user/tokens/verify` instead.

The response should report `success: true` and an active status. Check that:

- `CF_TOKEN` contains the token secret, not its ID.
- The value does not include the word `Bearer`.
- The token is currently valid and its IP restrictions allow the Worker.
- You redeployed after changing Cloudflare variables or secrets.

If you use a legacy Global API Key, set `CF_EMAIL` and `CF_API_KEY` instead of placing it in `CF_TOKEN`.

## Cloudflare error 10000 on Email Routing

Update the token so it can read the zone and manage its DNS, Email Routing settings, and Email Routing rules. The recommended scoped permissions are listed in the [deployment guide](deployment.md#required-configuration).

## Cloudflare error 2008 for existing MX records

Cloudflare Email Routing cannot be enabled while another mail provider's MX records are present. Kite shows a confirmation before replacing them. Continuing deletes the existing MX records and points incoming mail to Cloudflare Email Routing, so the previous provider will stop receiving mail. The `CF_TOKEN` needs **DNS Edit** permission for this action.

## Resend or SES domain stays "not verified"

The status is the provider's own, not Kite's. After the DNS records are added it can stay pending for several minutes (Resend and SES check public DNS, not Cloudflare's dashboard), and **Check status** re-asks the provider without creating anything. If one record stays stuck, look at the per-record statuses listed under the domain row, then check for a duplicate or older TXT record on the same name, a CNAME that is proxied through Cloudflare (it must be DNS only), or a record created at the wrong name (`send.example.com.example.com`). `dig TXT resend._domainkey.example.com +short` shows what the public sees.

## "This domain has MX records for another mail service"

Only one service can own a domain's MX records. Setting up a receiving provider shows the records it would replace and waits for your confirmation; confirming means the previous service stops receiving mail for that domain.

## Resend says the key can only send mail

A sending-only Resend key cannot add domains or webhooks. Replace it with a full-access key under the domain's Resend card, or add the domain in the Resend dashboard yourself (and, for receiving, create an `email.received` webhook pointing at `/api/inbound/resend`).

## SES receiving setup fails

- **Region.** SES receives mail only in some regions. Use one such as us-east-1, us-west-2 or eu-west-1.
- **Public address.** SNS must reach `/api/inbound/ses`, so `APP_URL` has to be a public HTTPS address; localhost does not work.
- **Permissions.** The AWS card lists the permissions the key lacks, with the IAM policy that grants them. Use **Re-check** after attaching it.
- **Sandbox.** An account in the SES sandbox can send only to verified addresses. Request production access in the SES console.
- **Subscription pending.** The SNS subscription confirms itself when SNS calls the endpoint; the checklist shows it as not ready until then. Use **Check again** after a minute.

## D1 error 7404: Database could not be found

D1 database IDs belong to a specific Cloudflare account. This error commonly means `wrangler.jsonc` contains an ID copied from another account.

For a reusable one-click deployment repository, remove the committed `database_id` and keep only `database_name`. Cloudflare can then provision the database in the target account.

For remote migrations after the first deployment:

1. Open the Worker's **Settings → Bindings** page in Cloudflare.
2. Open the `DB` D1 binding and copy its database ID.
3. Add that ID to your local `wrangler.jsonc`.
4. Run `npm run db:migrate:remote`.

Do not commit that account-specific ID to a reusable public repository.

## Scheduled backups are not running

Deploy the complete Worker with `npm run deploy`. A local Next.js server or a source-only update does not provision the cron trigger declared in `wrangler.jsonc`.

Also confirm that automatic backups are enabled under **Admin → Backups** and that the Worker has its `DB` and `BUCKET` bindings.

## A manual backup stays in Running

Since a manual backup is exported by the queue consumer, a row that never finishes means the export was interrupted: the invocation was killed, or the `kite-outbound` consumer did not run the message. The queue then delivers the message again, and that delivery makes the backup after all, 15 minutes after the first one started at the earliest. This stops after three interruptions: then nothing works on the backup any more and it is marked failed as below, so make a new one once you know what stops it. A self-hosted Kite does not wait those 15 minutes after a restart: it starts the interrupted backup again as soon as it is up, a nightly one too, also twice at most ([Restarts](self-hosting.md#operations)); the start after the third interruption marks it failed at once with "Backup was interrupted three times, so Kite stopped trying". Kite marks any backup left queued or running for more than 30 minutes as failed with "Backup was interrupted before it finished". The five-minute cron does this, and opening **Admin → Backups** does it too, so it also reports the row as failed next to a Delete button.

While the database is being restored, a backup waits: its row says "Waiting for the restore to finish". That is no interruption, and the 30 minutes start when the restore is over. A backup that failed with "The last restore did not finish" cannot be made before you use **Restore previous data** on the admin overview. When that says that the file of the safety backup is gone, restore another backup from the list on the Backups page.

Confirm that the `kite-outbound` queue exists and has a consumer (`wrangler.jsonc`), and that the Worker was deployed with the queue's consumer entrypoint. Then start the backup again and watch for the `backup.stale_marked_failed` and `queue.processing_failed` events in Logs.

## Inbound mail is not arriving

Confirm that:

- The deployed Worker is named `kite`.
- `services[].service` in `wrangler.jsonc` is also `kite`.
- Email Routing is enabled for the domain in Cloudflare.
- The mailbox has an Email Routing rule pointing to the Worker.
- If the domain receives through Resend or Amazon SES instead, its receiving checklist is all green, the MX record points at that provider, and `APP_URL` is a public HTTPS address.
- No backup is being restored, and no restore stopped half way: mail that arrives then waits and is delivered once the data is back ([details](operations.md#mail-that-arrives-during-a-restore)). **Admin → Overview** says so and offers **Restore previous data** when it stopped half way.

## "Another account is signed in now"

In the tab where you choose another account yourself, the page starts over as that account: an open message, a search and notices are closed, and a running upload stops. The last words of a message you were writing are first saved as a draft of the account you wrote them in; when that does not work within three seconds, Kite says so and does not switch. Try again then, or close the message. A message you have just sent counts too: Kite waits a moment for the server to accept it. When the server refuses it, the message is back on your screen and Kite does not switch. When there is no answer yet, Kite saves the message as a draft first and then switches; it stays only when that draft could not be saved. After a slow send and a switch, the draft of a message that did go out can stay behind, so look in Sent before you send it again. Signing out does not wait longer than that: what could not be saved by then is lost. When the server does not answer the switch or the sign-out itself, the page works again after some seconds and says that it did not work.

All tabs of one browser share one sign-in. When you sign in with another account, switch account or sign out in one tab, the other open tabs follow: each loads itself again as the account that is signed in now, or goes to the sign-in page. A tab on a message, folder or other record of the old account opens the list it was in instead.

A tab that still has something unfinished is not loaded again, so nothing you wrote is lost: an open composer, text typed in a field and not saved yet, a running upload, import or database update, or a message you can still undo. A notice covers the whole page instead, so nobody can read the mail behind it, after a switch and after signing out:

- **Go back to** *your address* switches the browser back to that account. The tab carries on where it was, draft saves, Drive uploads and an Undo that waited are finished, and the other tabs follow to that account.
- **Sign in again** appears when nobody is signed in any more, because you signed out or your session ended. It opens the sign-in page in a new tab; once you are signed in there with the same account, this tab carries on.
- **Discard and continue** gives up what was unfinished and loads the account that is signed in now.

Until then nothing more from that tab is saved or sent, so a message written for one account can never leave from the other. A message you had already sent is the exception: it goes out when its undo time is over, unless you go back before that and undo it. If pressing **Undo** is what brought up the notice, it is done as soon as you are back, if that is in time. A draft keeps what was saved before the switch, and the last words are saved when you return.

If your browser asks whether to leave the page and you stay, the notice offers its buttons again after a few seconds.
