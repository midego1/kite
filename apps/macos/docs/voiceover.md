# VoiceOver round

The Mac app's accessibility check (PLAN.md 1.3 and phase 5). GPUI reports an element to VoiceOver only when it has an
id and a role, and VoiceOver reads only that element's label: the text drawn inside it is not read. So the rule is the
same everywhere: an element that matters gets an id, a role and an `aria_label` that says what it shows.

## The tree is built when something first asks

GPUI (at the revision the app pins) builds its accessibility tree only once an assistive app asks for it, so a Mac
without VoiceOver pays nothing for it. The first question about a window gets the window alone: AccessKit answers
with GPUI's empty root node, which macOS leaves out, so an inspector sees just the window and its three title bar
buttons. GPUI then draws a frame and sends the full tree, and AccessKit tells macOS the window's content changed. On
the CI Mac that took 64 ms. VoiceOver follows that notice and reads the card. A tool that reads the tree once and
stops (a one-shot accessibility dump) has to ask a second time, or watch for the change, to see the content. That is
GPUI's design, not a missing role or label. The smoke run's `a11y` step asks the way such a tool does. It reports how
many of the card's names the first answer held (none on the CI Mac) but does not fail on that number, because an
assistive app that asked earlier, such as VoiceOver left on, makes the first answer complete. It waits for all five.

Building the tree from the first frame would make the first answer complete. It would also mean building the tree on
every frame for everyone, which is why the app does not do it.

## Known gap: headings may not be headings to VoiceOver

GPUI's `Role::Heading` (the sign-in title, the list's title, the reader's subject and the newest message's head)
reaches macOS through AccessKit 0.26.3, which gives it the role string `Heading` instead of AppKit's `AXHeading`. The
smoke run checks that role string, so it proves the element is there with its name, not that VoiceOver says "heading"
or lists it in the Headings rotor. That needs the manual round below. Nor does that AccessKit version pass the heading
level (`aria_level`) on to macOS.

A fix belongs in AccessKit, whose `Role::Heading` should map to `AXHeading`. GPUI has no setter for a role description
or subrole, so the app cannot correct it from its side. Only one role in this AccessKit version maps to `AXHeading`,
`Role::DocSubtitle`, and using it for every title would be a misuse that a fixed AccessKit would undo.

## Known gap: nothing is announced by itself

A status line, problem, notice or toast is read when VoiceOver reaches it, not spoken the moment it appears. GPUI (at
the revision the app pins) never marks a node as a live region, and AccessKit on macOS posts an announcement only for a
live node that carries a value; these nodes carry a label. Spoken announcements need a live setter in GPUI, or a value
and live setting on these nodes, and then a check on a Mac. Until then, the checks below say "read when reached".

## What the tests check

The smoke run (`app/src/smoke.rs`, step `a11y`, on the macOS VM) shows the sign-in window. It reads AppKit's
accessibility tree from inside the app, the way VoiceOver does, so it needs no Accessibility permission
(`kite_mac::accessibility::window_elements`). It fails unless the dialog holds the title as a heading, the line under
it as text, the address field and both buttons, each with its name and role. Its line in the log lists what it found.

`app/src/a11y_tests.rs` reads the source of the app and of `kite-glass` on every `cargo test`. It fails when:

- an element is given a role but no `aria_label`, or
- a `div()` answers a click but lacks an id, a role or a label.

A role or label set by a helper (`kit::glass_button`, `segment`, a rail item) is the helper's job. The kit's parts all
set both.

## What a person checks on a Mac

Turn VoiceOver on (⌘F5), use the demo mailbox (Look around first, or `KITE_DEMO=1`), and go through each screen with
VO-arrow keys and Tab. A mismatch is a bug against this list.

**Sign-in**
- The sheet is read as the dialog "Kite sign-in", then its title "Sign in to Kite", then the line on what it is for.
  Check that VoiceOver says "heading" for the title and lists it in the Headings rotor (see the known gap above).
- The address field is read with its name, and both buttons are read.
- A failed sign-in is read when VoiceOver reaches it.

**Rail**
- Each folder is read with its unread count ("Inbox, 2 unread").
- The current folder is read as selected.
- The Calendar and Drive entries are read only while those modules are on.

**List**
- The list's heading is read with its unread count, and VoiceOver says it is a heading (see the known gap above).
- Each row says sender, subject and date, then the read mark in words when something is unread ("2 of 5 unread"),
  then its position ("3 of 20").
- The density (View > Density) changes nothing that is said.
- A sync or offline line is read when VoiceOver reaches it.

**Reader**
- The subject is read as a heading, and the newest message's sender and date as a heading under it (levels 2 and 3
  in the app; see the known gap above for what reaches VoiceOver).
- An earlier message's head is a button that says whether it is expanded.
- A sender warning is read in full, once.
- Attachments are read with name, size and any flag.
- The message itself is in the web view, which VoiceOver reads as a web area: links and images with their alt text.
- Earlier messages say "Unverified sender" when Kite could not verify them.

**Triage**
- After `e`, `#`, `!`, `s` or `v`, the toast is read with its Undo when VoiceOver reaches it, and so is the toast
  of ⌘Z.

**Palette (⌘K) and Move to… (`v`)**
- The field is named.
- The rows are read with their keys and their position.
- "No command matches" is read when VoiceOver reaches it.

**Keyboard shortcuts (`?`)**
- The sheet is read as a dialog.
- Each group is a named list, and each row is read as one sentence ("Go to Inbox: G then I").

**Composer**
- Every field is named.
- The From choices are read as radio buttons with the address alone.
- Bounced-address notes and the status line are read when VoiceOver reaches them.
- An attachment problem is read as an alert when VoiceOver reaches it.

**Calendar**
- Each event is read as "title, day, from, to".
- The period title is read as the new day, week or month when VoiceOver reaches it.
- "N more on <date>" says the day it opens.
- An event cannot be made by dragging in the grid without a mouse. ⌘N makes one instead.

**Drive**
- Rows are read as "name, folder or size, modified, owner", with their position.
- The breadcrumbs are buttons with the folder's name.
- The status line, problems and notices are read when VoiceOver reaches them.
- Sheets (Move to, Share, Save to Drive, the risk warning) are dialogs whose texts are read in full.

Write down the macOS version and what was checked in the pull request that changes a screen.
