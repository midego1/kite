### Fixed

- When the file storage cannot be reached for a moment, opening or downloading a file from mail, Drive or a shared link now says so and asks you to try again, instead of saying that the file does not exist.
- A mailbox export that could not read every message says how many, and a finished one tells you when a message is in the file as plain text only.
  ![Settings, Export: a notice under the download button says that 3 messages are in the file as plain text only](/changelog/2026-12-26-export-text-only.webp)
- Files in Drive's trash stay until the storage they are on can be reached, so nothing is left behind there.
- After restoring a backup, Kite no longer sends a second reply to a request to the assistant that it had already answered.
