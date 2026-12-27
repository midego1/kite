### Fixed

- Mail you delete for good while the file storage cannot be reached no longer leaves its files behind: Kite deletes them once the storage is back. If that never happens, an administrator finds them under Activity.
- Mail apps and programs that use the API no longer get only the plain text of a formatted email while the file storage cannot be reached: they are told to try again and then get the whole email. When only one email cannot be read, they still get its text, so it is never missing from the list.
- Delete forever in Drive says so when nothing was deleted, and Activity names files left in the storage only when they are really gone from Drive.
- A spam report and Money Watch read the rest of an email later when the file storage cannot be reached, and Download all tells you to try again in a moment.
