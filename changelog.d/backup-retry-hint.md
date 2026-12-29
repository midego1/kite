### Fixed

- Full backups are more reliable: a damaged copy is no longer counted as complete, an interrupted retry keeps what it knew about a file, and a file storage that stops listing early is reported as an error.
- Restoring mail files puts back a copy unless its bytes prove it is damaged, and the Backups page says how many files came back without a check and that a new backup gives a copy Kite can check.
- The Backups page now says that Retry copying does not always help and that making a new backup does.
  ![The Backups page with an incomplete backup and a hint to make a new backup](/changelog/2026-12-29-backup-retry-hint-light.webp)
