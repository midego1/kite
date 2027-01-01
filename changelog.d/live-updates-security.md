### Security

- If you host Kite on your own server, [update it](https://github.com/midego1/kite/blob/main/docs/self-hosting.md#updating). Someone with an account on it could slow the server down or make it run out of memory through the connection for live updates. This update repairs those faults and limits how large a message on that connection can be.

### Fixed

- On a server you host yourself, a request with an address that can't be read now gets an error page. Before, it got no answer.
