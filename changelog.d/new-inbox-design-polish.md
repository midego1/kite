### Added

- The owner can choose which inbox design new accounts start with, under [Admin → General](/general); existing accounts keep theirs. It needs a database update from the [Admin overview](/admin) ([how to update](https://github.com/midego1/kite/blob/main/docs/deployment.md#updating-kite)).
  ![The setting for the inbox design that new accounts start with](/changelog/2026-12-08-new-inbox-default.webp)

### Fixed

- In the new inbox design, zooming to 200% no longer leaves only a sliver of mail, and right-to-left layouts keep the start of English subjects readable.
- Screen readers can jump to the message list and the reading pane of the new inbox design, and more labels are in Dutch and Arabic.
- In the new inbox design, choosing a mailbox from the account menu or the command palette now opens its list, as the sidebar does.
