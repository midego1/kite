### Fixed

- A full backup that was started twice at the same moment could be called complete without holding any mail files, or a good backup could be marked as failed. Now only one start does the work. An older backup cannot always be recognised as one of these, so make a new full backup to be sure.
- The result of a restore of mail files on the Backups page no longer shows two full stops after each other.
