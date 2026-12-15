# Upstream Mailflare feature port: auto-advance — 2026-12-08

Kite is a fork of [hieunc229/mailflare](https://github.com/hieunc229/mailflare) (AGPL-3.0). This record covers one
upstream feature from the range of the same day's security and bug-fix ports (`mailflare-security-2026-12-08.md`,
`mailflare-bugfixes-2026-12-08.md`, upstream `d4dc8337` to `867a88a3`), built in Kite's own code with tests that fail
without it. Attribution is in `NOTICE`.

## Taken

### Auto-advance after a move from the reader

**Upstream:** `e2f1bcf0` (#286).

After Archive, Move to trash, Delete forever, Report spam, Report phishing, Move to Inbox or a move to a folder from
the open reader (its toolbar, its keys or the command palette's actions for the open message), the reader opens the
next message instead of going back to the empty pane: the one Older (j) would open, else the one Newer (k) would
open, in the same order as those two buttons. With neither, it closes as before.

Differences from upstream:

- Always on, with no setting: upstream added a per-browser switch, off by default.
- No extra request. The next message is the neighbour the reader's Newer and Older already loaded for the open
  message (`MessageDetailNavigationProvider` publishes it in `src/components/messages/reader-advance.ts`); going on
  is the same client-side address change and thread warm-up as opening it from the list (`useLeaveOpenMessage`), and
  the server's next neighbours request no longer returns the moved message because it has left the folder. While j or
  k presses are still queued, or before the neighbours have arrived, the reader closes instead of guessing.
- Only to a message the list shows. Newer and Older walk the folder without the list's search, Unread only or search
  by meaning, so the reader goes on only when the next message is among the list's loaded rows (or a message one of
  them stands for, `useOpenRowBridge`) and closes otherwise: a second e must never archive mail the person never saw.
- Only where the list and the reader are on screen together. In one column (phones, and the **No split** reading
  pane) the list is not mounted while a message is open, so nothing publishes its loaded rows and the reader closes
  back to the list as before, which is also where the person sees what is next.
- Only the reader's own actions advance (they mark the left-view event `fromReader`). A row's buttons, a selection,
  a drop on a folder and the phishing warning still close the reader, and Snooze and Block close it too.
- The address is replaced, not pushed, so Back does not lead to the message that left. Undo puts the message back in
  the list and leaves the reader where it went on to.

Tests: `tests/left-view-utils.test.mjs`, `e2e/99-reader-closes-after-move.spec.ts`, `e2e/05-organise.spec.ts`.
