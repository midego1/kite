### Fixed

- A backup that starts while the database is being restored now waits until the restore is over, or starts again after it, and the Backups page says so. Before, it could hold half of the data and still be called complete; if you made a backup during a restore, make a new one.
- Copying the mail files of a backup no longer ends too early when the database is restored meanwhile.
- After restoring an older backup, your newer backups stay in the list, also when the restore stops half way.
- A backup you deleted can no longer come back in the list as complete without its files.
- A backup you delete while the database is being restored now stays deleted, and its files go when the restore is over. In the release before this one, the restore could still put it back in the list.
- After a restore that stopped half way, the daily cleanup no longer removes the originals of mail that is still to be put back.
