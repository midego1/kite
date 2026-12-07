/* Kite inbox prototype: synthetic sample mail. Every person, address and
   company here is invented; the .test domains cannot receive mail. */
(function () {
  "use strict";

  /* Working name of the product. Change it here; app.js writes it into the page and the tab title. */
  var BRAND = "Kite";

  var NOW = "2026-12-07T10:05:00";

  var mailboxes = [
    { id: "hello", address: "hello@northfield.test", kind: "Personal", tone: "sepia" },
    { id: "support", address: "support@northfield.test", kind: "Shared", tone: "green" },
    { id: "billing", address: "billing@tidewater.test", kind: "Shared", tone: "violet" }
  ];

  var folders = [
    { id: "inbox", name: "Inbox" },
    { id: "starred", name: "Starred" },
    { id: "snoozed", name: "Snoozed" },
    { id: "sent", name: "Sent" },
    { id: "drafts", name: "Drafts" },
    { id: "archive", name: "Archive" },
    { id: "spam", name: "Spam" },
    { id: "trash", name: "Trash" }
  ];

  var ME = { name: "Sam Devries", email: "hello@northfield.test" };

  function m(name, email, date, unread, body, extra) {
    var msg = { from: { name: name, email: email }, date: date, unread: !!unread, body: body };
    if (extra) { for (var k in extra) { msg[k] = extra[k]; } }
    return msg;
  }
  function me(mailbox, date, body) {
    var mb = mailboxes.filter(function (b) { return b.id === mailbox; })[0];
    return { from: { name: ME.name, email: mb.address }, date: date, unread: false, body: body, mine: true };
  }

  var threads = [
    { id: "t01", folder: "inbox", mailbox: "hello", subject: "Re: DNS cutover on Thursday", starred: false, messages: [
      me("hello", "2026-12-04T16:20", ["Hi Ilse,", "We plan to move the MX records for northfield.test on Thursday 10 December at 09:00. Receiving should pause for a few minutes at most.", "Does that time work on your side?"]),
      m("Ilse Bakker", "ilse@harbourline.test", "2026-12-04T17:02", false, ["Thursday is fine. I will tell the team to expect a short gap.", "Ilse"]),
      m("Ilse Bakker", "ilse@harbourline.test", "2026-12-07T09:31", true, ["One more thing: our TTL on the MX records is still 3600 seconds. I will lower it to 300 tomorrow morning so the switch is quick."]),
      m("Ilse Bakker", "ilse@harbourline.test", "2026-12-07T09:42", true, ["A question before Thursday: do you want the old forwarding address kept for a week, or removed the same day?", "Keeping it means late senders still reach you. Removing it means one place less to check.", "Ilse"])
    ] },
    { id: "t02", folder: "inbox", mailbox: "hello", subject: "DMARC summary for northfield.test, 3 to 6 December", starred: false, messages: [
      m("Postmaster report", "reports@mailcheck.test", "2026-12-07T09:15", true, ["Summary for northfield.test, 3 December to 6 December 2026.", "Messages seen: 412. Passed SPF and DKIM: 409. Failed both: 3, all from one address that is not in your SPF record.", "No action is needed unless the failing address is a service you use."], { attachments: [{ name: "northfield-dmarc-2026-12-06.xml", size: "18 KB" }] })
    ] },
    { id: "t03", folder: "inbox", mailbox: "billing", subject: "Invoice 2026-118 for November hosting", starred: false, messages: [
      m("Marek Nowak", "marek@nowak-systems.test", "2026-12-07T08:50", false, ["Hello,", "Attached is invoice 2026-118 for the November hosting work: 14 hours at the agreed rate. Payment is due within 30 days.", "Thank you, Marek"], { attachments: [{ name: "invoice-2026-118.pdf", size: "84 KB" }] })
    ] },
    { id: "t04", folder: "inbox", mailbox: "support", subject: "Question about shared mailboxes", starred: false, screener: true, messages: [
      m("Jonas Lind", "jonas@lindworks.test", "2026-12-07T08:03", true, ["Hi,", "We are three people answering support@ for our shop. If two of us open the same message, does the second person see that a reply is already being written?", "Thanks, Jonas"])
    ] },
    { id: "t05", folder: "inbox", mailbox: "support", subject: "Can you resend the export link?", starred: true, messages: [
      m("Aiko Tanaka", "aiko@tanaka-studio.test", "2026-12-04T15:44", false, ["Hello,", "The link to my mail export expired before I could download it. Could you send a new one?", "Aiko"])
    ] },
    { id: "t06", folder: "inbox", mailbox: "hello", subject: "Issue 212: a self-hosting roundup", starred: false, list: "Open Source Weekly", messages: [
      m("Open Source Weekly", "issue@osweekly.test", "2026-12-04T07:00", true, ["This week: three write-ups on running your own mail, a comparison of backup tools for SQLite, and a reader question about SPF records with more than ten lookups.", "The longer read is a field report from a two-person company that moved four domains in one afternoon and what they would do differently.", "You receive this because you subscribed at osweekly.test."])
    ] },
    { id: "t07", folder: "inbox", mailbox: "hello", subject: "Notes from the backup restore test", starred: false, messages: [
      m("Priya Raman", "priya@northfield.test", "2026-12-03T14:12", false, ["I restored last night's backup into a fresh database. It took 6 minutes and every mailbox came back, including attachments.", "One gap: the restore does not bring back routing rules. I added them by hand. Log attached."], { attachments: [{ name: "restore-log.txt", size: "9 KB" }] }),
      me("hello", "2026-12-03T14:40", ["Good to know about the routing rules. I will write them into the runbook so nobody has to remember them."])
    ] },
    { id: "t08", folder: "inbox", mailbox: "billing", subject: "Your December statement is ready", starred: false, messages: [
      m("Tidewater Hosting", "statements@tidewater-hosting.test", "2026-12-03T06:30", false, ["Your statement for December 2026 is ready in your account.", "Nothing is due: the balance was paid on 28 November."])
    ] },
    { id: "t09", folder: "inbox", mailbox: "hello", subject: "Re: Routing rule for receipts", starred: false, messages: [
      m("Daniel Osei", "daniel@northfield.test", "2026-12-02T10:05", false, ["Could receipts go straight to billing@ instead of landing in hello@ first? I forward about ten a week by hand."]),
      me("hello", "2026-12-02T10:31", ["Yes. I can add a rule that sorts anything with \"receipt\" or \"invoice\" in the subject into the billing mailbox. Any senders it should skip?"]),
      m("Daniel Osei", "daniel@northfield.test", "2026-12-02T11:18", true, ["Skip anything from Marek, he sometimes writes \"invoice\" in ordinary mail. Otherwise go ahead."])
    ] },
    { id: "t10", folder: "inbox", mailbox: "support", subject: "Webhook retries arrive twice", starred: false, messages: [
      m("Lena Fischer", "lena@fischer-labs.test", "2026-12-02T09:27", true, ["Hi,", "Since Monday every webhook for a new message reaches our endpoint twice, about two seconds apart. Both carry the same message id.", "Our endpoint answers 200 in under a second. Is there a retry setting I should look at?", "Lena"])
    ] },
    { id: "t11", folder: "inbox", mailbox: "support", subject: "Thanks for the quick fix", starred: false, messages: [
      m("Tom Okafor", "tom@okafor-print.test", "2026-12-01T17:50", false, ["The signature shows correctly again in every reply. Thank you for sorting that out the same day."])
    ] },
    { id: "t12", folder: "inbox", mailbox: "hello", subject: "Draft of the migration checklist", starred: true, messages: [
      m("Sofia Marchetti", "sofia@northfield.test", "2026-12-01T11:03", false, ["Here is the first draft of the checklist for moving tidewater.test. Twelve steps, in the order we did them for northfield.test.", "Step 7 (lowering the TTL a day ahead) is the one we forgot last time."], { attachments: [{ name: "migration-checklist.md", size: "4 KB" }] })
    ] },
    { id: "t13", folder: "inbox", mailbox: "hello", subject: "Verify your mailbox within 24 hours", starred: false, warning: "The link text says northfield.test, but it opens a different address. The sender also failed the SPF and DKIM checks.", messages: [
      m("Account security", "notice@northfeild-mail.test", "2026-11-30T22:14", true, ["Your mailbox will be suspended unless you verify it within 24 hours.", "Open the link below and sign in to keep your account.", "northfield.test/verify"])
    ] },
    { id: "t14", folder: "inbox", mailbox: "hello", subject: "Booking for the January workshop", starred: false, messages: [
      m("Hana Kobayashi", "hana@kobayashi-events.test", "2026-11-28T13:20", false, ["Hello Sam,", "Two places are reserved for you at the workshop on Tuesday 19 January. Please confirm the names of both attendees by 8 January."])
    ] },
    { id: "t15", folder: "inbox", mailbox: "billing", subject: "Receipt for domain renewal: tidewater.test", starred: false, messages: [
      m("Farid Haddad", "farid@haddad-domains.test", "2026-11-27T09:02", false, ["tidewater.test has been renewed for one year, until 27 November 2027. The receipt is attached."], { attachments: [{ name: "receipt-tidewater-2026.pdf", size: "61 KB" }] })
    ] },
    { id: "t16", folder: "inbox", mailbox: "support", subject: "Feedback on the unsubscribe notice", starred: false, messages: [
      m("Elif Yilmaz", "elif@yilmaz-atelier.test", "2026-11-26T16:35", false, ["The unsubscribe notice above newsletters is useful. One wish: let me hide it for lists I plan to keep."])
    ] },
    { id: "t17", folder: "inbox", mailbox: "hello", subject: "Lunch next week?", starred: false, messages: [
      m("Bram de Groot", "bram@degroot.test", "2026-11-25T12:10", false, ["Are you around on Wednesday or Thursday? There is a new place near the station I want to try."])
    ] },
    { id: "t18", folder: "inbox", mailbox: "support", subject: "Sign-in codes arriving late", starred: false, messages: [
      m("Nadia Rahman", "nadia@rahman-co.test", "2026-11-24T08:48", false, ["The one-time codes from our bank reach the inbox three to four minutes after I request them, and by then they have expired.", "Other mail arrives at once. Is there anything on the receiving side that could hold these back?"])
    ] },
    { id: "t19", folder: "inbox", mailbox: "hello", subject: "Scheduled maintenance: Saturday 12 December, 02:00 UTC", starred: false, messages: [
      m("Harbourline status", "status@harbourline.test", "2026-11-23T10:00", false, ["We will restart our mail relays on Saturday 12 December between 02:00 and 02:30 UTC.", "Mail sent to us in that window is queued and delivered afterwards. Nothing is lost."])
    ] },
    { id: "t20", folder: "inbox", mailbox: "support", subject: "Re: API key permissions", starred: false, messages: [
      m("Oskar Berg", "oskar@berg-tools.test", "2026-11-20T14:22", false, ["Can one API key be limited to reading a single mailbox? We want to give it to a reporting script."]),
      me("support", "2026-11-20T15:01", ["Yes. When you create the key, choose \"Read\" and pick the mailbox. The key then cannot send or see any other mailbox."])
    ] },

    { id: "t21", folder: "snoozed", mailbox: "hello", subject: "Contract renewal: decide by 15 December", starred: false, snoozedUntil: "Thu 10 Dec, 09:00", messages: [
      m("Kwame Mensah", "kwame@mensah-legal.test", "2026-11-30T11:40", false, ["The support contract renews on 1 January unless one side cancels by 15 December. Let me know whether you want to keep the same terms."])
    ] },
    { id: "t22", folder: "snoozed", mailbox: "billing", subject: "The card on file expires in January", starred: false, snoozedUntil: "Mon 4 Jan, 09:00", messages: [
      m("Tidewater Hosting", "billing@tidewater-hosting.test", "2026-11-29T06:30", false, ["The card ending in 4418 expires in January 2027. Add a new one before then so the February payment goes through."])
    ] },

    { id: "t23", folder: "sent", mailbox: "hello", subject: "Runbook: restoring a backup", starred: false, messages: [
      Object.assign(me("hello", "2026-12-03T15:10", ["Priya, I added the routing rules to the restore runbook as step 9. Please read it once and tell me if a step is unclear."]), { to: "priya@northfield.test" })
    ] },
    { id: "t24", folder: "sent", mailbox: "support", subject: "Re: Export link", starred: false, messages: [
      Object.assign(me("support", "2026-12-04T16:02", ["Hello Aiko, a new export link is on its way. It stays valid for seven days."]), { to: "aiko@tanaka-studio.test" })
    ] },
    { id: "t25", folder: "sent", mailbox: "billing", subject: "Payment sent for invoice 2026-104", starred: false, messages: [
      Object.assign(me("billing", "2026-11-28T10:15", ["Hello Marek, invoice 2026-104 was paid today by bank transfer."]), { to: "marek@nowak-systems.test" })
    ] },

    { id: "t26", folder: "drafts", mailbox: "hello", subject: "Backup schedule over the holidays", starred: false, messages: [
      Object.assign(me("hello", "2026-12-06T18:30", ["Priya, between 24 December and 2 January I would like backups to run twice a day instead of once."]), { to: "priya@northfield.test" })
    ] },

    { id: "t27", folder: "archive", mailbox: "hello", subject: "Welcome to Harbourline", starred: false, messages: [
      m("Ilse Bakker", "ilse@harbourline.test", "2026-11-12T09:00", false, ["Good to have Northfield on board. I am your contact for anything about the relays."])
    ] },
    { id: "t28", folder: "archive", mailbox: "support", subject: "Signature missing in replies", starred: false, messages: [
      m("Tom Okafor", "tom@okafor-print.test", "2026-12-01T09:12", false, ["Since this morning my replies go out without the signature. New messages still have it."])
    ] },
    { id: "t29", folder: "archive", mailbox: "billing", subject: "Invoice 2026-104 for October hosting", starred: false, messages: [
      m("Marek Nowak", "marek@nowak-systems.test", "2026-11-05T08:45", false, ["Attached is invoice 2026-104 for October: 11 hours."], { attachments: [{ name: "invoice-2026-104.pdf", size: "82 KB" }] })
    ] },

    { id: "t30", folder: "spam", mailbox: "hello", subject: "You have been selected for a storage upgrade", starred: false, messages: [
      m("Storage rewards", "win@storage-rewards.test", "2026-12-05T03:11", true, ["Claim 500 GB of free storage today. This offer ends at midnight."])
    ] }
  ];

  window.KITE_DATA = { brand: BRAND, now: NOW, me: ME, mailboxes: mailboxes, folders: folders, threads: threads };
})();
