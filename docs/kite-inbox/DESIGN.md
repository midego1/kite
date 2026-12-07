---
name: "Inbox prototype (working name: Kite)"
description: "Layered glass inbox held in front of a dusk sky. Static prototype with sample mail, light theme only."
colors:
  ink: "oklch(0.24 0.06 272)"
  ink-2: "oklch(0.39 0.055 272)"
  indigo: "oklch(0.42 0.17 268)"
  on-dark: "oklch(0.97 0.012 268)"
  on-dark-2: "oklch(0.86 0.045 268)"
  kite-a: "#8fb0ff"
  kite-b: "#a98df8"
  kite-a-hover: "#a3beff"
  kite-b-hover: "#b9a1fa"
  glass-rail: "oklch(0.22 0.075 270 / 0.48)"
  glass-list: "oklch(1 0 0 / 0.72)"
  glass-reader: "oklch(1 0 0 / 0.9)"
  glass-clear: "oklch(1 0 0 / 0.1)"
  glass-float: "oklch(1 0 0 / 0.96)"
  glass-toast: "oklch(0.2 0.07 272 / 0.84)"
  chip: "oklch(1 0 0 / 0.62)"
  chip-hover: "oklch(1 0 0 / 0.88)"
  row-hover: "oklch(1 0 0 / 0.5)"
  row-open: "oklch(1 0 0 / 0.94)"
  edge: "oklch(1 0 0 / 0.62)"
  edge-dark: "oklch(1 0 0 / 0.18)"
  hair: "oklch(0.3 0.08 270 / 0.1)"
  hair-strong: "oklch(0.3 0.08 270 / 0.56)"
  mark: "oklch(0.3 0.08 270 / 0.7)"
  shade: "oklch(0.14 0.015 272 / 0.4)"
  shade-float: "oklch(0.12 0.015 272 / 0.55)"
  scrim: "oklch(0.2 0.08 272 / 0.5)"
  notice-wash: "oklch(0.96 0.02 272 / 0.8)"
  selection: "oklch(0.78 0.13 285 / 0.5)"
  warn: "oklch(0.48 0.19 27)"
  warn-wash: "oklch(0.95 0.035 27 / 0.86)"
  star: "oklch(0.82 0.15 78)"
  star-edge: "oklch(0.56 0.13 62)"
  box-sepia: "oklch(0.6 0.13 62)"
  box-green: "oklch(0.56 0.1 190)"
  box-violet: "oklch(0.52 0.2 305)"
  box-sepia-on-dark: "oklch(0.84 0.11 70)"
  box-green-on-dark: "oklch(0.84 0.1 190)"
  box-violet-on-dark: "oklch(0.82 0.11 305)"
  sky-base: "#1b2668"
  sky-1: "#141c52"
  sky-2: "#22379a"
  sky-3: "#4a6ade"
  sky-4: "#8690f4"
  sky-5: "#b58ae8"
  sky-6: "#f09a90"
  sky-7: "#ffc8a2"
  sky-warm: "rgb(255 205 160 / 0.7)"
  sky-warm-edge: "rgb(255 160 150 / 0.28)"
  sky-deep: "rgb(15 20 70 / 0.75)"
  sky-deep-edge: "rgb(25 40 130 / 0.3)"
typography:
  headline:
    fontFamily: "Fira Sans, system-ui, -apple-system, Segoe UI, sans-serif"
    fontSize: "1.625rem"
    fontWeight: 700
    lineHeight: 1.15
  headline-compact:
    fontFamily: "Fira Sans, system-ui, -apple-system, Segoe UI, sans-serif"
    fontSize: "1.375rem"
    fontWeight: 700
    lineHeight: 1.2
  title:
    fontFamily: "Fira Sans, system-ui, -apple-system, Segoe UI, sans-serif"
    fontSize: "1.125rem"
    fontWeight: 700
    lineHeight: 1.3
  body:
    fontFamily: "Fira Sans, system-ui, -apple-system, Segoe UI, sans-serif"
    fontSize: "1rem"
    fontWeight: 400
    lineHeight: 1.62
  ui:
    fontFamily: "Fira Sans, system-ui, -apple-system, Segoe UI, sans-serif"
    fontSize: "0.875rem"
    fontWeight: 400
    lineHeight: 1.45
  ui-strong:
    fontFamily: "Fira Sans, system-ui, -apple-system, Segoe UI, sans-serif"
    fontSize: "0.875rem"
    fontWeight: 700
    lineHeight: 1.45
  meta:
    fontFamily: "Fira Sans, system-ui, -apple-system, Segoe UI, sans-serif"
    fontSize: "0.8125rem"
    fontWeight: 400
    lineHeight: 1.45
    fontFeature: "tnum"
  label:
    fontFamily: "Fira Sans Condensed, Fira Sans, system-ui, sans-serif"
    fontSize: "0.8125rem"
    fontWeight: 500
    lineHeight: 1.3
    fontFeature: "tnum"
  label-small:
    fontFamily: "Fira Sans Condensed, Fira Sans, system-ui, sans-serif"
    fontSize: "0.75rem"
    fontWeight: 500
    lineHeight: 1.2
    fontFeature: "tnum"
  lane-title:
    fontFamily: "Fira Sans Condensed, Fira Sans, system-ui, sans-serif"
    fontSize: "0.875rem"
    fontWeight: 700
    lineHeight: 1.2
rounded:
  pane: "1.125rem"
  pane-phone: "1rem"
  float: "0.875rem"
  ctl: "0.625rem"
  seg: "0.4375rem"
  key: "0.375rem"
  swatch: "2px"
spacing:
  gap: "0.75rem"
  gap-phone: "0.5rem"
  inset-xs: "0.375rem"
  inset-sm: "0.625rem"
  inset-md: "1rem"
  control: "2.25rem"
  control-touch: "2.75rem"
components:
  pane-rail:
    backgroundColor: "{colors.glass-rail}"
    textColor: "{colors.on-dark}"
    rounded: "{rounded.pane}"
    padding: "1rem 0.625rem 0.75rem"
    width: "16rem"
  pane-list:
    backgroundColor: "{colors.glass-list}"
    textColor: "{colors.ink}"
    rounded: "{rounded.pane}"
  pane-reader:
    backgroundColor: "{colors.glass-reader}"
    textColor: "{colors.ink}"
    rounded: "{rounded.pane}"
  pane-reader-empty:
    backgroundColor: "{colors.glass-clear}"
    rounded: "{rounded.pane}"
  button:
    backgroundColor: "{colors.chip}"
    textColor: "{colors.ink}"
    typography: "{typography.ui}"
    rounded: "{rounded.ctl}"
    padding: "0 0.875rem"
    height: "2.25rem"
  button-hover:
    backgroundColor: "{colors.chip-hover}"
  button-primary:
    backgroundColor: "{colors.kite-a}"
    textColor: "{colors.ink}"
    typography: "{typography.ui-strong}"
    rounded: "{rounded.ctl}"
    padding: "0 0.875rem"
    height: "2.75rem"
  button-primary-hover:
    backgroundColor: "{colors.kite-a-hover}"
  button-quiet:
    textColor: "{colors.ink-2}"
    rounded: "{rounded.ctl}"
    height: "2.25rem"
  button-quiet-hover:
    backgroundColor: "{colors.row-hover}"
    textColor: "{colors.ink}"
  icon-button:
    textColor: "{colors.ink-2}"
    rounded: "{rounded.ctl}"
    size: "2.25rem"
  icon-button-hover:
    backgroundColor: "{colors.chip-hover}"
    textColor: "{colors.ink}"
  view-switch:
    rounded: "{rounded.ctl}"
    padding: "2px"
  view-switch-segment:
    textColor: "{colors.ink-2}"
    rounded: "{rounded.seg}"
    padding: "0 0.5rem"
    height: "1.875rem"
  view-switch-segment-pressed:
    backgroundColor: "#fff"
    textColor: "{colors.ink}"
  search-field:
    textColor: "{colors.ink}"
    rounded: "{rounded.ctl}"
    padding: "0 2.25rem 0 2.375rem"
    height: "2.375rem"
  nav-item:
    textColor: "{colors.on-dark}"
    rounded: "{rounded.ctl}"
    padding: "0 0.625rem"
    height: "2.25rem"
  nav-item-current:
    textColor: "{colors.ink}"
    typography: "{typography.ui-strong}"
  row:
    textColor: "{colors.ink}"
    rounded: "{rounded.ctl}"
    padding: "0.5rem 0.375rem 0.5rem 0.75rem"
    height: "3.75rem"
  row-hover:
    backgroundColor: "{colors.row-hover}"
  row-open:
    backgroundColor: "{colors.row-open}"
  lane:
    backgroundColor: "{colors.glass-list}"
    rounded: "{rounded.pane}"
  notice:
    backgroundColor: "{colors.notice-wash}"
    textColor: "{colors.ink}"
    rounded: "{rounded.ctl}"
    padding: "0.625rem 0.75rem"
  notice-warn:
    backgroundColor: "{colors.warn-wash}"
    textColor: "{colors.ink}"
  compose-sheet:
    backgroundColor: "{colors.glass-float}"
    textColor: "{colors.ink}"
    rounded: "{rounded.pane}"
    width: "33rem"
  toast:
    backgroundColor: "{colors.glass-toast}"
    textColor: "{colors.on-dark}"
    rounded: "{rounded.float}"
    padding: "0.5rem 0.5rem 0.5rem 1rem"
---

# Design System: Inbox prototype (working name "Kite")

Recorded from the shipped build (`index.html`, `styles.css`, `app.js`, `data.js`) on 7 December 2026. Every value below is in that code. The product name is a working name: it is set once, as `BRAND` at the top of `data.js`, and `app.js` writes it into every `[data-brand]` element and into the document title. Build nothing that hard-codes it.

## Overview

**Creative North Star: "Glass Before the Sky"**

The inbox is a stack of glass sheets held in front of the sky the kite flies in. A dusk sky runs edge to edge behind everything: deep indigo at the upper left, through periwinkle and violet, to coral and peach at the lower right, drawn over with thin white isobars and a few pressure figures like a synoptic weather chart. The interface itself is three sheets at three depths. The far sheet is the rail, smoked and dark. The middle sheet is the conversation list, frosted white. The near sheet is the reader, bright enough to read long mail on.

The near sheet has two states and that is the memorable part of the system. With no message open it is clear glass: no blur, the kite on its line visible through it, one short hint card in the corner. Opening a message frosts it over into the reader in 350 ms.

Density is that of a working mail client: 14 px interface text, 36 px controls, two-line rows of 60 px. Colour outside the sky is rationed. Text is one ink-indigo family; the kite's periwinkle-to-violet gradient marks the single primary action; three small swatches say which mailbox a message belongs to.

There are two layouts, one list (the default) and mailboxes side by side. They share every part: the same row, the same reader, the same actions, the same glass. See Layout.

**Key Characteristics:**
- A dusk sky with isobars behind three depths of glass: smoked rail, frosted list, bright reader.
- The reader is clear glass until a message opens, then frosts.
- Every sheet has a one-pixel light edge, a lit top edge inside, and a soft shadow pulled underneath.
- Ink-indigo text in Fira Sans; Fira Sans Condensed for counts, labels and key caps; tabular figures on every number that changes.
- Read state is a disc filled by the unread share of the conversation.
- The mailbox a message belongs to is always on screen: a coloured swatch with its name in the row, or the lane it sits in.
- One list by default; a segmented switch turns it into one lane per mailbox.

**Not designed.** A dark theme (the build is light only). Bulk selection of several conversations. A snooze time picker (Snooze always means tomorrow 09:00). More than about four mailboxes side by side: the lanes scroll sideways past that, and nothing beyond three has been drawn. Do not infer rules for these from this document.

## Colors

A cool ink-indigo family for text and lines, white glass at stepped opacities for surfaces, and a sky that carries all of the warmth. OKLCH is the source format for everything except the sky stops and the kite gradient, which the build writes as hex.

### Primary
- **Ink Indigo** (`indigo`): the working accent. Focus rings, the caret and form accent colour, the unread read mark, the icon of a neutral notice, and the 2 px underline of a focused compose field.
- **Kite Periwinkle to Kite Violet** (`kite-a` to `kite-b`, a 135 degree linear gradient): the fill of the primary action only: New message in the rail, Send in compose, and the round compose button in narrow headers. Hover lightens both stops (`kite-a-hover`, `kite-b-hover`). Text on it is `ink`.

### Secondary
- **Warning Red** (`warn`) on **Warning Wash** (`warn-wash`): phishing notices, the warning flag in a row, and the address error under the To field. Nothing else is red.
- **Star Amber** (`star` fill, `star-edge` stroke): a starred conversation. Nothing else is amber.

### Tertiary
- **Mailbox Sepia, Mailbox Teal, Mailbox Violet** (`box-sepia`, `box-green`, `box-violet`): 8 px square swatches that identify a mailbox on light glass, in rows, lane heads and the thread header. The token for the teal is named `box-green`; its hue is 190.
- **The same three on smoked glass** (`box-*-on-dark`): lighter versions for the 10 px swatches in the rail. "All mailboxes" is a swatch split into the three in thirds.

### Neutral
- **Ink** (`ink`): all primary text on light glass.
- **Ink Soft** (`ink-2`): secondary text, previews, times, placeholders, resting icons.
- **On Dark** (`on-dark`) and **On Dark Soft** (`on-dark-2`): text on the rail and the toast; the soft one for the rail's section label and footnote.
- **Glass tones** (`glass-rail`, `glass-list`, `glass-reader`, `glass-clear`, `glass-float`, `glass-toast`): the sheets, far to near. See Elevation & Depth.
- **Fills on glass** (`chip`, `chip-hover`, `row-hover`, `row-open`): buttons and rows are more white laid on the sheet, never a new hue.
- **Edges** (`edge` on light sheets, `edge-dark` on the rail and toast): the one-pixel border of a sheet.
- **Hairlines** (`hair` between rows and sections, `hair-strong` for control borders and key caps).
- **Mark Grey** (`mark`): the outline of a read mark and an unstarred star.
- **Shade** (`shade`, `shade-float`): the colour of every drop shadow; never pure black.
- **Scrim** (`scrim`) behind the drawer, **Notice Wash** (`notice-wash`) behind a neutral notice, **Selection** (`selection`) for selected text.
- **Sky** (`sky-1` to `sky-7`, a 112 degree linear gradient with stops at 0, 20, 40, 58, 73, 89 and 100 percent; `sky-base` is the page colour behind it). Two soft radial fields sit on top: a warm one at the lower right (`sky-warm` through `sky-warm-edge` to transparent) and a deep one at the upper left (`sky-deep` through `sky-deep-edge` to transparent). Isobars are 1 px white at 30 and 16 percent, alternating; pressure figures are white at 62 percent.

### Named Rules
**The Sky Carries the Colour Rule.** Sheets, fills and controls are white or ink at an opacity. Hue on the interface is limited to indigo, the kite gradient, red for warnings, amber for stars and the three mailbox swatches. A new hue on a control is a mistake.

**The One Gradient Rule.** The kite gradient belongs to the mark and to the primary action. Reply, Forward, Archive and every other action are plain glass buttons.

**The Mailbox Always Visible Rule.** A conversation never appears without its mailbox: swatch and short name on the second line of a row in the list, the lane head when side by side, swatch and full address under the subject in the reader. In a lane the row drops its own tag because the lane already says it.

## Typography

**Display Font:** none. There is no display face; the largest text is the 26 px pane title.
**Body Font:** Fira Sans 400, 500, 700 (with system-ui, -apple-system, Segoe UI, sans-serif), self-hosted as latin woff2 in `assets/fonts`.
**Label Font:** Fira Sans Condensed 500, 700 (with Fira Sans, system-ui, sans-serif), self-hosted.

**Character:** One humanist sans doing everything, with its condensed cut for the small factual things: counts, mailbox tags, lane heads, key caps. Weight, not size, separates unread from read.

### Hierarchy
- **Headline** (700, 1.625rem, 1.15 to 1.2, balanced wrapping): the pane title ("Inbox") and the subject of the open conversation. Drops to **Headline Compact** (1.375rem) in the lanes header strip at 900 px and wider, and for the subject when the reader is narrower than 27rem or the viewport is under 700 px. The product name in the rail is also 1.375rem 700.
- **Title** (700, 1.125rem, 1.3): headings of the empty state, the no-message hint and the help dialog. The compose sheet heading is 1rem 700; help section headings are 0.875rem 700.
- **Body** (400, 1rem, 1.62, at most 68ch): the text of a message. The compose textarea is 1rem at 1.55.
- **UI** (400, 0.875rem, 1.45): the base. Rows, navigation, buttons (500), notices. Unread rows set sender and subject in 700.
- **Meta** (400, 0.8125rem, tabular figures): counts line under the title, times, message header labels, file sizes, field labels, the position counter.
- **Label** (Condensed 500, 0.8125rem; 0.75rem for mailbox tags, message counts in a row and key caps; tabular figures): rail section label, navigation counts, lane counts.
- **Lane Title** (Condensed 700, 0.875rem, 1.2): the mailbox address at the head of a lane.

### Named Rules
**The Weight Means Unread Rule.** Bold in a row means there is something unread in it: sender, subject and time step up to 700 and 500. Do not use bold in a row for anything else.

**The Tabular Figures Rule.** Every count, time, date and size sets `font-variant-numeric: tabular-nums`, so columns of numbers do not shift as mail arrives.

**The Condensed Is for Facts Rule.** Fira Sans Condensed is for counts, tags, lane heads and key caps. Sentences and names stay in Fira Sans.

## Layout

The app is a full-viewport grid (`100dvh`, body does not scroll) with one gap value on every side and between every sheet: `gap` (0.75rem; 0.5rem under 700 px). Each sheet scrolls inside itself with thin scrollbars. Spacing inside sheets is literal rem values on a 0.125rem step; the recurring ones are 0.375rem, 0.625rem and 1rem. Only `gap` is a custom property.

### The two layouts

The root `.app` carries `data-layout`, and `<html>` mirrors it for the sky.

**`data-layout="list"` (default).** Three columns: the rail (16rem), the list (`minmax(24rem, 0.8fr)`, about 500 px at 1440), the reader (`1fr`). The list sheet holds a toolbar (search, check for new mail), a header (title, counts line, view switch) and the rows. A mailbox chosen in the rail filters the list.

**`data-layout="lanes"` (side by side).** The list sheet stops being a sheet: its border, fill and blur are removed, and it becomes a column of two things. First a header strip of the same frosted glass (4rem tall, title and counts at the left, then a fixed 11.5rem search, check for new mail, the switch). Under it, one lane per mailbox, each lane a frosted sheet of its own with a 3rem head (swatch, address in Lane Title, one count: "N unread" or "All read"). Lanes are `minmax(15rem, 1fr)` columns that scroll sideways with scroll snapping when they do not fit. The work area becomes `minmax(0, 2.2fr)` for strip and lanes and `minmax(21rem, 1fr)` for the reader, so the reader stays as a narrower right column (about 355 px at 1440). In a lane the row is stacked: sender and time, then subject on up to two lines, then preview on up to two lines at 0.8125rem, with the star at the lower right. Lanes always show every mailbox; choosing one mailbox in the rail returns to the list layout filtered to it. Loading, search and empty states apply per lane.

**How they relate.** Same rail, same reader, same row parts, same actions, same glass tone for list and lanes. The lanes are the list sheet cut into its header and one column per mailbox.

**Switching.** A segmented control in the list header with two segments, List and Side by side. `V` toggles. The start view is `?view=lanes` in the address if present, otherwise the value stored under the localStorage key `inbox.layout`, otherwise list. Left and Right step between lanes.

### Breakpoints

| Width | List layout | Lanes layout |
|---|---|---|
| 1200 px and up | rail 16rem, list, reader | rail, strip and lanes, reader as right column. From 1200 to 1339 the switch shows icons only |
| 900 to 1199 | rail 13.75rem, list 21rem, reader | rail and lanes only; an open message replaces the lanes, with a Back button. The kite and the pressure figures are not drawn |
| 700 to 899 | rail becomes a drawer (at most 18rem, more opaque, over a scrim); list 20rem, reader | drawer; the strip goes back to the stacked toolbar and header; lanes at least 17.5rem; an open message replaces the lanes |
| under 700 | one sheet at a time (`data-view="list"` or `"reader"`); reader actions move to a bottom bar | lanes are 86 percent wide with mandatory snap, so the next one peeks in |

The CSS conditions are `max-width: 1199px`, `max-width: 899px`, `max-width: 699px`, plus `min-width: 1200px` and the 700 to 899 band for the lanes. Under 700 px every control grows to 2.75rem, rows to 4rem, the compose sheet becomes full screen, and the toast spans the width (lifted above the bottom bar when the reader is showing).

### Container queries

Sheets adapt to their own width, not the viewport. The list sheet and every lane are a container named `list`; the reader is a container named `reader`.

- `list` at 44rem and wider: rows become one line (mark, an 11rem sender column, subject and preview, flags, mailbox, time) at 2.5rem.
- `list` at 26rem and narrower: the view switch drops its words and keeps its icons.
- `reader` at 38.4rem and narrower: toolbar buttons keep only their icons; the position counter is hidden.
- `reader` at 32rem and narrower: a notice stacks its action under its text.
- `reader` at 27rem and narrower: tighter toolbar, 1.25rem thread padding, compact subject.

### Named Rules
**The One Gap Rule.** The distance from the viewport edge to a sheet and between any two sheets is `gap`. The sky shows through that gap everywhere, at the same width.

**The Same Parts Rule.** A new layout rearranges the existing row, reader and actions. It does not get its own row design or its own actions.

## Elevation & Depth

Depth is the subject of the system. It is made from four things together: how opaque the sheet is, how much it blurs what is behind it, a light edge, and one soft shadow pulled under the sheet with a negative spread. Shadows are tinted with `shade`, never black.

### The glass

| Depth | Sheet | Fill | Backdrop |
|---|---|---|---|
| Behind everything | Sky | gradient, two drifting fields, isobars, the kite | none |
| Far | Rail (smoked) | `glass-rail` | blur 28px, saturate 1.6 |
| Middle | List, lanes, lanes header strip (frosted) | `glass-list` | blur 28px, saturate 1.6 |
| Near, message open | Reader (bright) | `glass-reader` | blur 28px, saturate 1.6 |
| Near, nothing open | Reader (clear) | `glass-clear` | no blur; saturate 1.2, brightness 1.03 |
| Above | Compose sheet, help dialog | `glass-float`; the dialog uses white at 92 percent | blur 36px, saturate 1.7 (dialog 1.6) |
| Above | Toast (smoked) | `glass-toast` | blur 20px, saturate 1.4 |

The blur radius is the custom property `--blur` (28px). The help dialog dims and blurs the page behind it by 4px. Where `backdrop-filter` is not supported the three sheets fall back to near-opaque fills (rail 0.92, list 0.96, reader 0.98 alpha). The drawer rail is raised to 0.8 alpha and the phone list to white at 0.8, because they sit over more of the sky.

### Shadow Vocabulary
- **Sheet** (`inset 0 1px 0 oklch(1 0 0 / 0.85), 0 22px 44px -22px var(--shade)`): every light sheet. The inset line is the lit top edge.
- **Smoked sheet** (`inset 0 1px 0 oklch(1 0 0 / 0.26), 0 22px 44px -22px var(--shade)`): the rail.
- **Clear sheet** (`inset 0 1px 0 oklch(1 0 0 / 0.6), inset 0 0 60px oklch(1 0 0 / 0.1), 0 22px 44px -22px var(--shade)`): the reader with nothing open; the inner glow is what makes clear glass visible.
- **Floating sheet** (`inset 0 1px 0 #fff, 0 30px 60px -20px var(--shade-float), 0 8px 18px -10px var(--shade-float)`): compose. The dialog uses `0 30px 70px -20px`; the toast `0 18px 36px -16px` with a 20 percent lit edge.
- **Open row** (`0 8px 18px -10px var(--shade), inset 0 0 0 1px #fff`): the selected conversation lifts off the list.
- **Hint card** (`0 14px 30px -16px var(--shade)`): the "No message open" card.
- **Primary action** (`inset 0 1px 0 oklch(1 0 0 / 0.75), 0 8px 16px -10px oklch(0.1 0.01 272 / 0.7)`).
- **Hairline** (`0 1px 0 var(--hair)`): the divider under a row, a toolbar or a lane head, drawn as a shadow so it takes no space.

### Motion

One easing for everything that moves in response to the person: `cubic-bezier(0.16, 1, 0.3, 1)` (`--ease`). Colour and background changes take 150 ms with the default easing.

- 150 ms: hover and pressed states; a button moves down 1 px when pressed.
- 200 ms: the star (it shrinks to 0.88 while pressed).
- 250 ms: the toast rises in.
- 280 ms: the drawer slides in from the left.
- 300 ms: the compose sheet rises 1.25rem from 0.985 scale.
- 350 ms: the reader frosts or clears (fill, edge, shadow and backdrop together); a newly opened thread settles up 0.5rem; the kite changes size between layouts.
- Loading skeleton bars pulse between full and 45 percent opacity over 1.1 s.
- Ambient: the two sky fields drift over 46 s and 58 s, the chart over 80 s, the kite sways on its line over 9 s and tilts over 5.5 s, all ease-in-out, alternating.
- Under `prefers-reduced-motion: reduce` every animation and transition is off.

### Named Rules
**The Three Depths Rule.** Far is dark and smoked, middle is frosted, near is bright. A new sheet takes one of these three tones according to how close it is to the reading. It does not get a fourth.

**The Clear Until Opened Rule.** The reader with nothing open is clear glass with no blur, so the kite and sky show through; it frosts only when there is a message to read. The empty reader holds one hint card and nothing else.

**The Lit Edge Rule.** A sheet is never just a translucent rectangle. It has a one-pixel light border, a lit top edge inside, and a soft tinted shadow underneath.

## Shapes

Rounded rectangles at two main radii: sheets at 1.125rem (`--r-pane`; 1rem under 700 px) and everything a person presses at 0.625rem (`--r-ctl`). Smaller floating cards (the toast, the hint card) sit between at 0.875rem. A segment inside the view switch is 0.4375rem, a key cap 0.375rem, a mailbox swatch a 2 px rounded square. The only circles are the read mark and the skeleton's placeholder for it.

Borders are one pixel: `edge` on light sheets, `edge-dark` on dark ones, `hair-strong` on controls. Dividers are hairline shadows, not borders. Sheets clip their contents. Icons are inline SVG line drawings on a 24 unit grid, stroke 1.6, round caps and joins, 1.125rem (1rem inside rows and the switch), in `currentColor`. The mark is a four-sided kite with white cross spars, drawn inline in the rail; the same silhouette, in white with tinted panels, flies in the sky on a thin white line with a tail.

## Components

### Buttons
Glass you can press: a little more white than the sheet, a clear border, no hue.
- **Shape:** 0.625rem radius, 2.25rem tall, 0 0.875rem padding, 500 weight, icon and label 0.5rem apart.
- **Default:** `chip` fill, `hair-strong` border, `ink` text. Hover goes to `chip-hover`; pressed moves down 1 px.
- **Primary:** the kite gradient, white 70 percent border, 700 weight, 2.75rem tall, the Primary action shadow. Hover lightens the gradient. One per region: New message, Send.
- **Quiet:** no border or fill, `ink-2` text; hover takes `row-hover` and `ink`. Used for Discard.
- **Icon button:** 2.25rem square, no border, `ink-2`; hover `chip-hover` and `ink`; disabled at 40 percent. On the rail it is `on-dark` with a 16 percent white hover. A primary icon button carries the kite gradient for compose in narrow headers.
- **Reader tool:** a default button with icon and label (Reply, Archive, Snooze, Delete) that collapses to an icon-only square when the reader is narrow, and to borderless icons in the phone bottom bar.
- **Focus:** a 2 px `indigo` outline offset 2 px on everything; `on-dark` on the rail and toast.

### View switch
The control that changes layout. A segmented pair inside a 2 px padded track with a `hair-strong` border and a white 40 percent fill.
- **Segment:** 1.875rem tall, 0.4375rem radius, 1rem icon and a label, `ink-2`.
- **Pressed:** white fill, `ink` text, a small shadow (`0 1px 3px oklch(0.14 0.015 272 / 0.3)`). State is `aria-pressed`.
- **Narrow:** labels hide and icons remain (list container at 26rem and under; lanes layout from 1200 to 1339 px). Under 700 px segments are 2.75rem.

### Read mark
The signature. A 0.875rem disc in front of every conversation, filled clockwise from the top by the share of its messages that are unread, in eighths.
- **Read:** an empty ring, 1.5 stroke, `mark`.
- **Partly unread:** the ring plus a filled sector, `indigo`. The share is rounded to eighths and kept between one and seven, so a partly unread conversation never looks read or fully unread.
- **Unread:** a full disc, `indigo`.
- Each mark has a text equivalent for assistive technology ("Read.", "2 of 4 unread.", "Unread."). The help dialog carries a legend of four marks.

### Conversation row
- **Default (two lines, 3.75rem):** mark, sender with the message count in Label Small, flags (attachment, warning), time; then subject with the preview after it in `ink-2`, and the mailbox tag at the right. A separate star button, 2.5rem wide, ends the row.
- **Wide (list container 44rem and up):** one line at 2.5rem.
- **In a lane:** stacked, subject and preview clamped to two lines each, no mailbox tag, star at the lower right.
- **States:** hover `row-hover`; unread sets sender and subject bold and the time in `ink` 500; open takes `row-open` with the Open row shadow; keyboard focus is a 2 px `indigo` outline drawn inside the row. Starred fills the star with `star` and strokes it `star-edge`.
- **Loading:** skeleton rows of rounded bars and a disc in ink at 14 percent, pulsing. Twelve in the list, four per lane.
- **Dividers:** a hairline shadow under each row.

### Navigation (rail)
On smoked glass, in `on-dark`.
- **Item:** 2.25rem tall (2.75rem under 700 px), 0.625rem radius, icon, name, count at the right in Label.
- **Hover:** white at 12 percent.
- **Current folder:** white at 92 percent with `ink` text in 700 and a small shadow; the one bright thing on the dark sheet.
- **Chosen mailbox:** white at 20 percent with a 34 percent white border, 700. A mailbox is a filter (`aria-pressed`), a folder is a place (`aria-current`), and they look different on purpose.
- **Order:** mark and name, the primary action, folders, a "Mailboxes" label, mailboxes, then a footer link to shortcuts and a one-line note that this is a prototype.
- **Narrow:** under 900 px the rail is a drawer opened from a menu button in the list toolbar, over `scrim`, closed by its own close button, the scrim or Esc.

### Search field
- **Style:** 2.375rem tall (2.75rem under 700 px), 0.625rem radius, `hair-strong` border, white at 66 percent, a faint inner shadow, a search icon at the left and a `/` key cap at the right that disappears on focus, once there is text, and under 900 px.
- **Focus:** fill goes solid white with the indigo outline tight on the border.

### Reader
- **Empty:** clear glass and one hint card (white at 80 percent, 0.875rem radius) at the lower left with a heading and one sentence naming the keys.
- **Open:** a 3.5rem toolbar (tools at the left; position counter with previous and next at the right), then the thread: subject in Headline, a meta line (mailbox swatch and address, message count), notices, messages.
- **Message:** a three-row header (From, To, Date as a definition list with a 3rem label column), body at 68ch, attachments as chips (2.5rem, name in 500, size in Meta). Earlier messages fold to one 2.75rem line of sender, preview and time that expands on click.
- **Reply row:** plain buttons under the last message.
- **Phone:** Back at the top left, previous and next at the top right, the actions as a bottom bar.

### Notices
A bordered strip above the messages: icon, one sentence that begins with a bold term, one or two buttons at the right (stacked under the text when the reader is narrow).
- **Neutral** (`notice-wash`, `hair-strong` border, `indigo` icon): first mail from a new sender (Approve, Deny), mailing list (Unsubscribe), snoozed (Move to Inbox now), draft (Continue writing).
- **Warning** (`warn-wash`, `warn` border, icon and bold term): possible phishing.

### Compose sheet
A floating sheet at the lower right, 33rem wide, on `glass-float`.
- Heading row with a close button that keeps a draft; From (a select of mailboxes), To, Subject as borderless fields with a 4.5rem label column and hairlines between; the message textarea; a footer with Send (primary), a line saying sending can be undone for 5 seconds, and Discard (quiet) at the right.
- **Field focus:** the field row turns white with a 2 px `indigo` line along its bottom, in place of an outline.
- **Error:** a `warn-wash` strip under the To field with the problem and what a complete address needs, in `warn` 500.
- Under 700 px it fills the screen with square corners.

### Toast
Smoked glass at the lower left, aligned with the list. One sentence saying what happened, and an Undo button (white 12 percent fill, 40 percent border, 700) when the action can be reversed: archive, trash, snooze, send. It leaves after 6 seconds.

### Empty and no-result states
Plain text in the list sheet: a Title heading saying what is true ("Trash is empty"), one sentence saying how things get there, and where useful a button. In a lane, one line in `ink-2`.

### Help dialog
A native dialog, 42rem, two columns (one under 700 px): the keyboard shortcuts as key caps with descriptions, and the read mark legend. Key caps are Condensed 500 0.75rem in a `hair-strong` bordered cap.

## Do's and Don'ts

### Do:
- **Do** read the product name from `BRAND` in `data.js` and write it into `[data-brand]` elements and the title. "Kite" is a working name, not a settled brand.
- **Do** give every new sheet one of the three glass tones, a one-pixel `edge` border, the lit top edge and the Sheet shadow, with `blur(28px) saturate(1.6)` behind it.
- **Do** keep the reader clear while nothing is open and let it frost in 350 ms when something opens.
- **Do** keep `gap` (0.75rem, 0.5rem under 700 px) between every sheet and the viewport edge so the sky shows evenly.
- **Do** show the mailbox of every conversation: swatch and name in the row, or the lane head.
- **Do** use the read mark for read state and bold weight only for unread.
- **Do** set counts, times and sizes in tabular figures, and counts and tags in Fira Sans Condensed.
- **Do** make sheets respond to their own width with the `list` and `reader` container queries; use the 1199, 899 and 699 breakpoints only for what the whole page does.
- **Do** make every control at least 2.75rem under 700 px, keep the 2 px focus outline, and turn all motion off under reduced motion.
- **Do** give anything that moves or sends mail a toast with Undo.

### Don't:
- **Don't** present "Kite" as the product's final name or hard-code it in markup or copy.
- **Don't** put the kite gradient on anything but the mark and the primary action.
- **Don't** add a hue to a control or a sheet; warmth belongs to the sky.
- **Don't** set interface text straight on the sky. The only text drawn there is the chart's pressure figures, which are decoration and hidden from assistive technology.
- **Don't** blur the empty reader or fill it with content; it holds one hint card.
- **Don't** give the side-by-side layout its own row, reader or actions; it rearranges the same parts.
- **Don't** use black or untinted grey shadows; shadows are `shade` and `shade-float`.
- **Don't** treat this as a specification for a dark theme, bulk selection, a snooze time picker or more than about four mailboxes side by side. None of those is designed.
