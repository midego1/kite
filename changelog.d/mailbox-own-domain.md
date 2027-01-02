### Changed

- A new mailbox now gets its own address only. Turn on **Use all domains** in [Admin → Mailboxes](/mailboxes) to use the name on your other domains too. Mailboxes you already have do not change.
  ![The Create mailbox form with Use all domains turned off](/changelog/2027-01-02-new-mailbox-domains.webp)

### Fixed

- A problem with one domain no longer stops you from creating a mailbox with its own address on another. If a mailbox on all domains cannot be set up, Kite takes back what it changed in mail routing, or tells you to check it, and admins see which address failed.
- Setting up Cloudflare receiving again on a domain now also brings back aliases there of mailboxes on other domains, and no longer puts a mailbox with one address on all your domains.
