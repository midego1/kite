### Fixed

- A mail is no longer sent without one of its files: when a file can no longer be read, Kite stops the send, tells you which file it is and keeps your draft.
- A draft saved from a mail app now appears only once all its files are on it, and one that could not be saved leaves nothing behind.
- A forward now appears only once its files are on it, so one that failed can no longer be sent without them.
- When the file storage cannot be reached for a moment, a waiting mail stays waiting and a received mail is tried again, instead of the files being treated as gone.
