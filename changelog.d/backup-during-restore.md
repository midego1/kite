### Fixed

- A backup that starts while the database is being restored now waits until the restore is over, or starts again after it, and the Backups page says so. Before, it could hold half of the data and still be called complete; if you made a backup during a restore, make a new one.
  ![The Backups page during a restore: a new backup and the copy of the mail files wait until it is over](/changelog/2026-12-30-backup-waits-for-restore-light.webp)
- Copying the mail files of a backup no longer ends too early when the database is restored meanwhile.
- After restoring an older backup, your newer backups stay in the list, also when the restore stops half way. Your backup schedule and how long backups are kept stay as they are too.
- A backup you deleted can no longer come back in the list as complete without its files.
- A backup you delete while the database is being restored now stays deleted, and its files go when the restore is over. In the release before this one, the restore could still put it back in the list.
- While the database is being restored, or after a restore that stopped half way, the daily cleanups of mail and Drive no longer remove files that are still to be put back.
- When a restore stopped half way and the safety backup is gone, you can now restore another backup instead.
- The Backups page still shows your backups when the file storage cannot be reached, and says so.
