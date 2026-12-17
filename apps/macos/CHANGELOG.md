# Kite for macOS: changelog

The Mac app has its own versions (`macos-v0.1.0` and on) and its own release notes here, apart from the web app's
`CHANGELOG.md` and `VERSION` (docs/macos-app/PLAN.md, section 5.1). Nothing is released yet.

## Unreleased

### Added

- Kite > Check for Updates… looks for a newer version, and the app also looks once a day by itself after asking you
  the first time. Updates are checked against the app's own signature before they are installed. Turn on Kite > Get
  Beta Updates to get test versions early.
- VoiceOver reads more of the app: status lines, problems and notices are read when you reach them, list rows say how
  much of a conversation is unread and where they are in the list, and Drive's paths and Calendar's "more" links say
  where they lead. The sign-in window reads its title and the line under it too. VoiceOver does not yet speak a new
  notice by itself, and may not yet call titles headings or list them in its Headings rotor.
- Press `?` (or `⌘/`, or Help > Keyboard Shortcuts) for a list of every key you can use, grouped by where it works.
- Choose how much room each message in the list gets with View > Density: Compact, Default or Comfortable, as on the
  web. Your choice is kept on this Mac.
- Help > Open Log File opens the app's own log, for when something goes wrong. Nothing in it leaves your Mac.
- New mail arrives on the Mac within moments while the app is open, with a notification you can archive or mark as
  read from, for the same mail the web tells you about, and the Dock icon shows the same unread count as the web.
  Several messages at once are told in one notification.
- Write mail on the Mac: New Message (`c` or `⌘N`), Reply (`r`), Reply All (`a`) and Forward (`f`) open a composer in
  its own window, with the Mac's spelling, autocorrection and dictation in the message. Replies and forwards start with
  the subject, recipients and quote the web gives them.
- Send mail from the Mac with `⌘↩`: it waits for your undo-send delay, with Undo, and then goes out once, also when the
  connection drops at that moment. If Kite cannot confirm it went out, the message comes back to you with a note to
  look in Sent first, and that note stays until you send it again. Choose the From address among those you may send
  as, and addresses that bounced before are named and asked about once, as on the web. Signing out with a message not
  sent yet asks first: send it now or discard it. Signing in as someone else keeps such messages on the Mac as drafts
  until that account signs in again, as it keeps drafts not saved to Kite yet. A message still waiting when the app
  quits goes at the next start, and the app says so.
- Attach files to a message with Attach…, `⇧⌘A` or by dropping them on the composer, within the limits your Kite sets.
  Files that can hide a program carry the same warning as on the web, and a forward brings the original's attachments
  along, naming any it leaves out and why. When Kite cannot take or hand over a file for a while, only that message
  waits: it says so and is tried again, and a message being sent comes back to you if it keeps failing for about
  twenty minutes. A draft that still fails after that is tried again when you change it or start the app again.
- The reader warns you, as the web does, when Kite could not fully verify who sent a message: the open message says
  why under its subject, in red when the sender's domain check failed or the name copies one of your contacts, and
  earlier messages of the conversation carry an "Unverified sender" badge.
- Drafts are kept on the Mac as you type, so nothing is lost when the app quits or crashes (an open composer comes back
  at the next start), and they are saved to your Drafts on Kite a few seconds after you stop typing. Delete Draft
  removes one from both.
- Sort your mail on the Mac: archive (`e`), move to Trash (`#`), move to Spam (`!`), star (`s`), mark read or unread
  (`⇧I`, `⇧U`) and move to a folder (`v`), from the keys, the Message menu or the command palette. It shows at once,
  works offline and is sent when Kite can be reached, and `⌘Z` or the note at the bottom takes it back. Delete Forever
  (in Trash and Spam) and deleting a draft ask first, as on the web. Reporting spam, which teaches the spam filter,
  stays on the web.
- Your calendar on the Mac: week, day and month, and the next 90 days beside them, also offline. Repeating events keep
  their own time zone, as on the web. Open it with `⌘2` or `g c` and go back to mail with `⌘1`; inside it, `t` is
  today, `j` and `k` (or the arrows) move a period, `d`, `w` and `m` switch the view, and `/` searches your events.
- Changes made on another device show up on the Mac within moments while the app is open.
- Plan your week on the Mac: make an event with `c`, `⌘N`, a click or a drag in the day grid, drag it to move it or
  drag its bottom edge to change its end, and edit or delete it from its details (`↩` edits, `⌫` deletes). For a
  repeating event Kite asks whether you mean only this one, this and the following, or all of them. Every change shows
  at once, works offline and can be undone with `⌘Z` or from the note at the bottom.
- Invitations go out from the mailbox you choose when you add guests, and updates from the event's own mailbox; a
  sign-in that may not send mail saves the event and its guests without inviting them. Undoing a delete never invites
  the guests again, and a change that may already have sent invitations is never sent twice.
- Reminders for your events, 10 minutes before by default: change the time or turn them off from the command palette.
- A calendar that was turned off for you, or that this sign-in may no longer read, is removed from the Mac, and comes
  back without restarting the app once it is turned on again.
- Your Drive on the Mac: My Drive, Recent, Shared with me and Trash, with folders, a path to go back up and columns
  to sort by name, owner, date or size, also offline for what you looked at before. Open it with `⌘3` or `g f`.
  Space shows a file with Quick Look, `⌘O` opens it in its own app, and Download To… saves a copy where you like.
- Files from Drive are marked as downloaded from the internet, so your Mac checks them before they run. Kite does not
  open or preview a file that can run a program or hide other files (an installer, a script, an archive): it shows it
  in Finder instead, for you to open only if you expected it. Moving onto such a file while Quick Look is open closes
  the preview.
- When Drive is turned off for you, or this sign-in may no longer read it, Kite removes your Drive and its downloaded
  files from the Mac, and shows it again once it is back.
- Organize your Drive on the Mac: make folders, rename, move (also by dragging a file onto a folder), move to the
  Trash, restore and delete for good. Every change shows at once and can be undone with `⌘Z` or from the note at the
  bottom; something changed on another device in the meantime is left as it is.
- Upload files and folders by dragging them from Finder into Drive, or with Upload Files…. Large files upload in the
  background, pause and resume, and pick up where they were after a restart or a lost connection, without ever
  making a second copy.
- Share files and folders with people, and make or copy public links, as on the web. A sign-in that may only read
  Drive keeps it read-only and says so.
- Save attachments to Drive from the mail you are reading: one with its own Save to Drive…, or all of them with Save
  All to Drive… or `⌃⌘S`, into a folder of yours. Kite copies them on the server, so nothing is downloaded first,
  and you follow them, or try again, in Drive's list of uploads. A file Kite flags as risky is saved only once you
  have read why and accepted it, as on the web. The folder picker works from the keyboard, and a save interrupted
  by a lost connection never ends up as two copies.

- Search your mail as you type, on the Mac and offline: words, "phrases" and the operators from:, to:, subject:,
  has:attachment, is:unread, is:starred, before: and after:. When you pause, Kite adds what it finds that the Mac
  does not hold yet. `/` searches, `⎋` clears.
- The command palette: `⌘K` lists every command that applies where you are, with its key, and runs the one you
  type.
- The text fields of the app understand the Mac's editing keys: word and line moves and deletes, selection, undo and
  redo, and input methods.
- Sign in to your Kite in the system's sign-in sheet, with your password and second step on Kite's own page; the app
  keeps only a token, in your Keychain, and Sign out removes it with the app's copy of your mail.
- Your mail on the Mac: the newest mail of every folder first, older mail and message bodies in the background (paused
  in Low Power Mode and on a low battery), and new mail every minute.
- The rail with your folders, mailboxes and their unread counts, the conversation list and the reader: HTML mail as
  it was written, with remote images held back until you load them, and plain text drawn by the app. What you open is
  marked read, also when you are offline, and Kite hears about it as soon as it can be reached.
- A demo mailbox to look around in before signing in.
- Sign in with your email address as well as your Kite's address. The app keeps one account: signing in as someone
  else removes the previous account's sign-in and mail from the Mac.
- New mail is also checked when you come back to the window and when the Mac wakes.
- Phase 1, the foundation: the app's window in the glass design (sky, rail, list and reader sheets, light and night),
  the command registry that keys, menus and the coming command palette share, the local mail store, the launch
  measurement and the builds and checks behind it. The app does not sign in or show mail yet.

### Changed

- The app's copy of your mail takes less room on disk after many changes.
- Keys without ⌘ (such as `j` or `g`) now type in a field instead of acting on the list.
- Opening a conversation that changed rebuilds it in the background, and only when what it shows changed.
- After a change in a large mailbox, the app checks its older mail in batches instead of all at once.
- Signing in again right after signing out waits until the previous account has fully stopped.
- The example module is off unless asked for (debug builds only).
- A search with more matches than it lists shows the newest mail, by the date it arrived. The app updates its copy of
  your mail once to keep it in that order.
- Searching for unread or starred mail with words is faster, and so is writing a batch of changes from Kite.
- Kite's own results for from: and subject: are filtered like the Mac's, so a search for "anna" no longer adds mail
  from Joanna.
- Typing with an input method (such as Japanese) searches when you confirm the text, not for every mark.
- With one letter left in the search, the earlier results are dimmed and the app asks for one more letter.
- After a change, all of your folders are checked again together, so the check ends sooner.
- A message Kite sends again with new text shows the new text in the open reader. Kite updates its copy of your mail
  once for this.
- before: and after: start the day at the right moment in time zones whose clocks change twice that day.
- A long search keeps its from: and subject: filters, and an accented letter counts as one letter however it was
  typed.
