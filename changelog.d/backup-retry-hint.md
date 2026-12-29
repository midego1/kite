### Fixed

- Full backups are more reliable: a copy that arrives damaged is noticed and made again, an interrupted retry keeps what it knew about a file, and a file storage that stops listing early is reported as an error.
- Restoring mail files checks every file up to 64 MB while it puts it back. The Backups page says how many came back without a check, and why a copy of the wrong size was not used and what to do.
- The Backups page now says that Retry copying does not always help and that making a new backup does.
  ![The Backups page with an incomplete backup and a hint to make a new backup](/changelog/2026-12-29-backup-retry-hint-light.webp)
