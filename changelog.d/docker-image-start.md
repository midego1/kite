### Fixed

- #554 The Docker image starts again instead of restarting in a loop, and the example settings file the Docker install guide asks you to copy is now included.
- Resend and Amazon SES keys given as environment variables now work in the Docker install, and the first-run setup refuses the example secret values that were published.
- First-run setup in the Docker install no longer stops when no outgoing mail setting is set; it only warns, since sending can be set up later.
