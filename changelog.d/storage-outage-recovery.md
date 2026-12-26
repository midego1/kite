### Fixed

- After an outage of the file storage, mail that was waiting to be sent goes out by itself. If it takes longer than a day, the message is marked as failed with the reason, and you can move it back to Drafts and send it again.
- Mail received just before an outage of the file storage is no longer lost: Kite delivers it when the storage is back, and alerts an administrator if that takes longer than six days.
- A request mailed to the assistant during an outage of the file storage is answered afterwards, or you get a reply that it could not be read.
