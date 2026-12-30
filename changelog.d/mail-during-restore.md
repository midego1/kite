### Fixed

- Mail that arrives while a backup is being restored is no longer lost. Kite keeps it and delivers it when the restore is over, also when a restore stopped half way and the data is put back days later.
  ![The Backups page during a restore says that mail that arrives is kept and delivered when it is done](/changelog/2026-12-30-mail-waits-for-restore-light.webp)
- After you restore an older backup, Kite now waits a week before its daily cleanup of mail, Trash and Drive. Until then you can go back to a newer backup and still have the original of every message in it.
- Deleting files forever in Drive is refused while a backup is being restored, so a file can no longer come back in the list without its content.
- Deleting a domain is refused while a backup is being restored, so its mailboxes cannot come back half removed.
- A nightly backup that cannot be made because a restore stopped half way is now in the list as failed, instead of missing without a word.
- After a restore from another Kite stopped half way, restoring one of your own backups no longer empties the list of backups.
