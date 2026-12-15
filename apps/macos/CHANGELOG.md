# Kite for macOS: changelog

The Mac app has its own versions (`macos-v0.1.0` and on) and its own release notes here, apart from the web app's
`CHANGELOG.md` and `VERSION` (docs/macos-app/PLAN.md, section 5.1). Nothing is released yet.

## Unreleased

### Added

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
