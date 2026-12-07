# Inbox proof of concept: handoff

A design proof of concept for the inbox, built as static HTML, CSS and JavaScript with sample mail. It is meant to be implemented in the real project; nothing here talks to a backend. "Kite" is a working name.

## What to open

- `kite-inbox-poc.html`: everything in one file (styles, script, sample data and fonts inlined). Open it from disk.
- `index.html` with `styles.css`, `app.js`, `data.js` and `assets/fonts/`: the same thing as separate files, easier to read.
- `index.html?view=lanes` opens straight into the side-by-side view.
- `DESIGN.md` and `.impeccable/design.json`: the design system (colours, type, spacing, components) taken from this build.
- `PRODUCT.md`: the product facts this design assumes, all from the project README.
- `assets/fonts/OFL.txt`: the SIL Open Font License 1.1 for Fira Sans and Fira Sans Condensed. It covers the `.woff2` files in `assets/fonts/` and the same fonts inlined as base64 in `kite-inbox-poc.html`.

## The two views

One switch in the list header, labelled List and Side by side, changes the view. The V key does the same. The choice is remembered in `localStorage` (`inbox.layout`).

1. **List (default).** Three sheets of glass: folders and mailboxes on the left, one list of conversations in the middle, the reader on the right. The rail's mailbox entries filter the list to one mailbox.
2. **Side by side.** The list becomes a header strip plus one lane per mailbox. Each lane head shows one count: "N unread" or "All read", and "N drafts" or "N sent" in those folders. The reader stays on the right as a narrower pane. Lanes always show every mailbox; choosing a single mailbox in the rail returns to the List view for that mailbox.

Both views use the same row, the same reader and the same actions. In a lane the row is stacked (sender and time, subject, two lines of preview) and the star sits at the bottom right of the row. Folders, search, loading and empty states apply per lane in the side-by-side view (each lane shows its own "nothing here" line).

## Behaviour by width

| Width | List view | Side by side |
|---|---|---|
| 1200 px and up | rail, list, reader | rail, header strip and lanes, reader |
| 900 to 1199 px | rail, list, reader | rail and lanes; an open message replaces the lanes, with a Back button. The kite and the pressure figures are not drawn here |
| 700 to 899 px | rail becomes a drawer; list and reader | drawer; lanes at least 280 px wide, so two show and the third peeks in; an open message replaces the lanes |
| below 700 px | one pane at a time; actions in a bottom bar | lanes are swiped sideways, one per screen with the next one peeking in |

## States that are designed

Unread, partly read, read (the disc in front of each row is filled by the unread share of the conversation); selected row; starred; loading skeleton; empty folder; search with and without results; phishing warning; first mail from a new sender (approve or deny); mailing list with unsubscribe; snoozed; draft; compose (new, reply, forward, draft) with address validation and a 5 second undo for send; undo for archive, trash and snooze; the shortcuts and marks dialog.

No message open is a state of its own: the reader is clear glass with the kite visible behind it, and it frosts over when a message opens.

## Keyboard

J and K or the arrow keys move through the rows, Enter opens, S stars, U toggles read, E archives, # moves to Trash, R replies, C composes, / searches, V switches the view, Left and Right step to the neighbouring mailbox in the side-by-side view, ? opens the shortcuts, Esc closes what is open. Rows use a roving tabindex, so Tab passes through the list in one stop.

## Changing the name

The name is set once: `BRAND` at the top of `data.js`. `app.js` writes it into every element marked `data-brand` and into the tab title. The mark is one inline SVG in the rail in `index.html`. This changes the visible name only: the data global (`window.KITE_DATA`), the `--kite-*` colour tokens and the `kite` class names in the code still carry the working name and need a find-and-replace when the real name is known.

## Not designed here

A dark theme; selecting several conversations at once; a snooze time picker (snooze goes to tomorrow 09:00); user-made folders; rich text in compose; settings. More than three or four mailboxes side by side scroll sideways; that case has not been drawn in detail.

## Not checked

Screen readers; browsers other than Chromium; real mail content (long subjects and HTML mail are only approximated by the sample data).
