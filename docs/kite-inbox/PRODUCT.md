# Product

<!-- impeccable:product-schema 1 -->

Source of every fact below: the README of github.com/midego1/kite, which the owner pointed to when asked what Kite is (6 December 2026). Nothing here is invented; open points are marked as open.

## Platform

web

## Stack

Static HTML/CSS/JS, one page, sample data, no backend. Set by the brief for this prototype ("standalone static prototype"). The real product is a Next.js app on Cloudflare Workers; this folder does not touch it.

## Users

Developers, indie founders and small teams who already keep their domains on Cloudflare and want a real inbox for `you@yourdomain` without paying per seat or running a mail server. Also self-hosters who want hackable email with an API. They run the install themselves: they deploy it, update it and back it up.

## Product Purpose

Kite is a self-hosted email inbox for your own domains that runs in your own Cloudflare account. It receives mail through Cloudflare Email Routing and sends through Cloudflare, Resend or Amazon SES. Open source (AGPL-3.0), every feature free. Status: early beta.

## Positioning

Your mail lives in your own D1 database and R2 bucket, in your own account, with no license keys and no per-seat price. It is a real inbox (shared mailboxes, search, folders, snooze, undo send, routing rules), not only forwarding.

## Operating Context

- One person usually has several mailboxes across one or more domains (personal and shared, such as a support address). "All mailboxes" shows them in one Inbox with a label per email; replies go out from the mailbox the email arrived in.
- Web app only. No native mobile app; the web interface has a mobile layout. No IMAP/SMTP server for desktop clients.
- Light and dark themes exist in the product.

## Capabilities and Constraints

Confirmed in the README and relevant to an inbox screen:

- Folders: Inbox, Starred, Snoozed, Sent, Drafts, Archive, Spam, Trash, plus user folders. Stars, snooze, archive, spam and trash, with undo for archive and trash.
- Search over mail.
- Conversations (threads) with attachments.
- Compose with rich text, signatures, a send preview and undo send for a few seconds.
- Email HTML is shown in a sandboxed frame; remote images are blocked until allowed.
- Screener: first mail from a new sender waits until approved or denied.
- Mailing-list notice with Unsubscribe.
- Phishing warnings on risky mail.
- Interface language: English only.

Out of scope for this prototype (they exist in the product, not on this screen): Calendar, Drive, Money Watch, Kite AI, Admin, Settings.

## Brand Commitments

- Name: Kite is the working name. The owner plans to make the product part of a suite of apps that runs fully on Cloudflare and is looking for a new suite name; none is chosen (7 December 2026). The name is therefore set in one place (`brand` in `data.js`).
- Mark: the kite glyph from `public/kite.svg` in the repo (a four-sided kite, blue-to-violet gradient, white cross spars).
- Binding for this prototype, in the owner's words (6 December 2026): "extremely nice and visually appealing one to watch, layered, glassy".
- Chosen direction, in the owner's words (7 December 2026): concept 1 "maar met de optie om meerdere mailboxen naast elkaar te zetten, de default is echt zoals 1 is". One list is the default view; mailboxes side by side is an option.
- The owner asked for the inbox "from scratch"; the product's current look (zinc neutrals, near-black primary, one blue accent, Geist) is evidence, not a constraint.

## Evidence on Hand

- README and screenshots in the repo (`docs/assets/readme/inbox-light.webp` and others), all showing invented demo data.
- No customer names, testimonials, usage numbers or benchmarks are on hand; none may be shown.
- All mail in this prototype is synthetic sample data.

## Product Principles

1. The mail belongs to the person running the install; the interface says where things are and never hides what happens to a message.
2. A real inbox first: reading, answering and filing mail quickly outranks every extra.
3. Several mailboxes are the normal case, so which mailbox a message belongs to is always visible.
4. Actions that lose or send something can be undone.

## Accessibility & Inclusion

The product keeps secondary text at WCAG AA contrast and ships a dyslexia-friendly font option and text-size settings. For this prototype: WCAG AA contrast, full keyboard operation, visible focus, reduced-motion respected.
