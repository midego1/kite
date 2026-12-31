### Fixed

- On a server you host yourself, half written files that a stopped server left behind are now removed after a week. Before, they stayed on the disk for good, and one could be as large as a whole backup.
- A backup that several files hold up goes on more often instead of ending as interrupted. A mail file that changed after it was copied no longer counts as missing from that backup.
- A restored mail file counts as not checked when its copy in the backup is not what was backed up. Before, it could count as checked.
