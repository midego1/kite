### Changed

- While mail files are included, Kite never deletes your last complete backup because of its age as long as every newer one is incomplete or failed ([how long backups are kept](https://github.com/midego1/kite/blob/main/docs/operations.md#retention-for-new-installs)).

### Fixed

- A backup made while your file storage could not be reached tries those files again. If some still miss, [Backups](/backups) and your alerts say that it is incomplete, how many files and why.
  ![The backup history shows an incomplete backup, with how many mail files are missing and why](/changelog/2026-12-26-incomplete-backup-light.webp)
- **Restore mail files** now also brings back the original messages of connected accounts. Kite kept them in full backups before, but a restore left them out.
- Restoring from an incomplete backup first tells you what is missing, and a restore during a storage outage leaves your mail files alone and says what did not come back.
- Full backups now also work with S3 storage that encrypts files with your own keys. Before, every mail file in such a backup could be reported as failed.
