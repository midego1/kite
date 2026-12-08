/** Node's own default, and the smallest value `MAX_HTTP_HEADER_SIZE` may set. */
const NODE_DEFAULT_MAX_HEADER_SIZE = 16 * 1024;

/**
 * Request header budget of the self-hosted HTTP server (upstream Mailflare #405). The relay Worker sends a message's
 * whole header map in one `X-Kite-Headers` request header, and a Gmail message with Cloudflare's ARC and
 * Authentication-Results headers on top passes Node's 16 KiB default, which Node answers with 431 before any route
 * runs: the relay fails and Email Routing defers the mail. `MAX_HTTP_HEADER_SIZE` (bytes) overrides it.
 */
export const DEFAULT_MAX_HTTP_HEADER_SIZE = 64 * 1024;

export function resolveMaxHeaderSize(value: string | undefined): number {
	const size = Number(value);
	return Number.isInteger(size) && size >= NODE_DEFAULT_MAX_HEADER_SIZE ? size : DEFAULT_MAX_HTTP_HEADER_SIZE;
}
