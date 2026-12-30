### Fixed

- A copy or restore of mail files that keeps stopping at the same place now ends as failed, so you are warned and can try it again, instead of staying busy for ever.
- When copying mail files was slow, one of its workers could finish late and take mail off the list of a full backup that Kite called complete, so a restore left that mail out. That can no longer happen. A backup made earlier does not show it, so make a new full backup to be sure.
- Deleting a backup now also removes files that an interrupted backup left in storage.
- A backup marked as failed or running although its file is good is completed when Kite looks at it again.
- Self-hosted: a backup that a restart interrupted, the nightly one included, starts again as soon as Kite is up.
- A backup you delete while the database is being restored keeps its files until the restore is over. If the restore puts that backup back on the list, it is still whole.
