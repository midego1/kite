### Fixed

- When the file storage cannot be reached for a moment, opening or downloading a file from mail, Drive or a shared link now says so and asks you to try again, instead of saying that the file does not exist.
- A mailbox export that could not read every message says how many, and a finished one tells you when a message is in the file as plain text only.
  ![Settings, Export: a notice under the download button says that 3 messages are in the file as plain text only](/changelog/2026-12-26-export-text-only.webp)
- Kite no longer drops a Drive file from its lists while the storage cannot delete it. Delete forever says so and lets you go on, and an administrator can see under Activity what stayed in the storage.
- One damaged or archived file in the storage no longer holds up a mailbox export or the storage clean-up, and an email waiting for an archived file says why it was not sent.
- After restoring a backup, Kite no longer sends a second reply to a request to the assistant that it had already answered.
