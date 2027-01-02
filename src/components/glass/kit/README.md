# The glass kit

The parts of the glass design (`docs/kite-inbox/DESIGN.md`), without anything about mail in them. The inbox is built
from them; other screens can be.

See every part in light and dark at `/dev/glass-kit` while `npm run dev` runs. The page does not exist in a production
build.

## Where things are

| What | Where |
| --- | --- |
| Tokens (colours, inks, radii, gaps, fonts), the sky, the sheets, their fallbacks | `src/app/glass.css` |
| The kit's classes | `src/app/glass-kit.css` |
| The shared controls and page parts (`src/components/ui/`) in the design | `src/app/glass-ui.css` |
| The app frame: page panels, their menu, the phone's bars | `src/app/glass-shell.css` |
| The components | this folder; `index.ts` lists them |
| The sheet itself | `../glass-sheet.tsx` |

Tokens are CSS variables (`--ink`, `--ink-2`, `--hair`, `--chip`, `--r-ctl`, …) and Tailwind names with a `glass-`
prefix (`text-glass-ink`, `rounded-glass-pane`, `p-glass-gap`). **They only have values under
`<html data-design="glass">`**, which every signed-in page has while the design is chosen, **or inside an element with
`data-glass-scope`**, which a public page puts on its outermost element (the home page does; `PublicGlassPage` does it
for the others). A signed-in route outside the list in `src/components/inbox-design-utils.ts` (`APP_PATH`) has to be
added there. Under `data-glass-scope` a sheet is a plain element with `data-glass-sheet`: `GlassSheet` itself follows
the visitor's design.

A screen's own glass rules go in its own file, `glass-<area>.css`, imported by that area's layout (not by
`globals.css`), and **every selector starts with the switch and the area's root**:

```css
:root[data-design="glass"] [data-area="settings"] .ui-card { … }
:root[data-design="glass"].dark [data-area="settings"] .panel-header { … }
```

A stylesheet stays in the document after a client navigation, so without `[data-area]` a rule for Settings would also
restyle Admin or Drive afterwards. The areas are `settings`, `admin`, `calendar` (with Booking), `assistant` (For you,
Kite activity, agent review), `finance` and `drive`; their pages already carry the marker. A wrapper made for it has no
box (`contents`), so style what is inside. A dialog, menu or popover is portaled out of the page, and a component can
appear on another area's page: put `data-area` on its own root, for example `<DialogContent data-area="settings">`.
`tests/inbox-design.test.mjs` checks both the selectors and the roots. The `ui/` components already look right: use
them, and mark nothing that only needs their glass look.

## Parts

| Component | What it is | Props worth knowing |
| --- | --- | --- |
| `GlassSheet` | A pane of glass over the sky; the same element with classic classes when the design is off | `depth` (`far` rail, `middle` list, `near` reading, `clear` empty, `float` above), `as`, `classicClassName`, `glassClassName`, `enabled` |
| `GlassButton` | A button with words | `variant`: `default`, `primary`, `quiet`; button attributes except `type` (always `button`) |
| `GlassIconButton` | A square button with one icon | `label` (required, read aloud), `variant`: `quiet`, `primary` |
| `GlassIcon` | One line icon of the design | `name`, `size` in rem |
| `GlassKey` | A key cap | children |
| `GlassSearchField` | Search box with key cap and clear button | `value`, `onClear`, `clearLabel`, `shortcutKey`, `extra`, `children` (results), input attributes |
| `GlassSegmented` | A row of choices with one on | `label`, `value`, `options` (`value`, `label`, `icon`, `disabled`, `wrap`), `onChange`, `iconOnly` (the icons alone, the words read aloud) |
| `GlassToolbar` | The 3.5rem bar at the top of a sheet | `divided` |
| `GlassListRow` | A two-line row | `lead`, `title`, `text`, `meta`, `aside`, `trailing`, `selected`, `open`, `href` or `onClick` |
| `GlassSwatch`, `GlassTag` | A picked colour, alone or with a name | `color`, `prefix` (read aloud only) |
| `GlassNotice` | An inline notice with actions. `warn` (red) is for danger such as phishing, `caution` for what falls short of it. With `fold`, actions wrap under the text and the folded content takes the full width | `tone` (`neutral`, `caution`, `warn`), `icon`, `term`, `actions`, `fold` |
| `GlassCard` | A card floating on clear glass or the sky | children (`h2`, `p`) |
| `GlassEmptyState` | What an empty list says | `title`, children, `actions` |
| `GlassBone` | One bar of a loading placeholder | `className` for the width |

There is no toast in the kit yet: the app's toasts are drawn as smoked glass by `src/app/glass-compose.css` (the
`kite-toast` classes), and the compose sheet repeats the `float` sheet there because it is a fixed window of its own.

## Do

- Put content on a sheet, and pick the depth by how much someone reads there.
- Pass words in, already translated. No component here calls `t()` or knows about mail, mailboxes or routes.
- Give every icon button a `label`, and put a name next to every swatch (or in hidden text).
- Don't submit a form with a kit button. Use `Button` from `@/components/ui/button`, which waits for the page to be interactive.
- Use logical properties and utilities (`ms-`, `pe-`, `inset-inline-start`), so the screen mirrors.
- Add a part to the preview page and this table when you add one, and run `tests/glass-contrast.test.mjs` after
  changing a token.

## Don't

- Don't make a sheet a scroll container (its blur lies on a pseudo-element, which would scroll away); scroll a child.
- Don't nest blurred sheets or add more blur than the tokens have: every repaint under a sheet is paid for twice.
- Don't add endless animations to a screen with sheets.
- Don't write colours in a component. A new colour is a token with a light and a night value.
- Don't put screen logic in a kit component; wrap it in the screen instead, as `messages/glass-list-header.tsx` does
  with `GlassToolbar`.
