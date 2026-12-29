### Fixed

- Receiving through Resend can be set up again now that Resend uses its own mail servers for incoming mail.
- An exported mailbox file keeps lines that start with "From" exactly as written, also after importing it again. A mailbox file from an older Kite or another app can lose one ">" on lines that start with ">>From"; see [Modules](https://github.com/midego1/kite/blob/main/docs/modules.md#what-an-import-keeps).
- Self-hosted servers now accept mail with very long headers, such as some Gmail messages, from the email relay. If a proxy such as nginx stands in front of Kite, raise its header limit too; see [Self-hosting](https://github.com/midego1/kite/blob/main/docs/self-hosting.md#configuration-reference).
- The email relay passes on headers written in other scripts; deploy the relay again to get it, as described in [Self-hosting](https://github.com/midego1/kite/blob/main/docs/self-hosting.md).

### Changed

- Kite reads less of the database when a mail app syncs over JMAP and when mail arrives, which keeps large mailboxes quick.
