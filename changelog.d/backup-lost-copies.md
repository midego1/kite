### Fixed

- A short storage hiccup no longer makes Kite throw away a good copy of an email from a backup. A copy that cannot be checked, or differs from the original, is kept; [Backups](/backups) says how many there are, and a new backup settles it.
- When the list of files in a backup is damaged, **Retry copying** now finds copies of emails you deleted since, checks them and uses them again.
  ![The backup history says how many files were found again and how many could not be checked yet](/changelog/2026-12-27-backup-found-copies-light.webp)
- **Restore mail files** says how many files it put back without being able to check their content.
