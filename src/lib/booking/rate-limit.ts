import { createLogger } from "@/lib/logger.mjs";

const log = createLogger("booking");

/**
 * Public booking takes no login, so each IP gets a small budget to stop slot flooding. Unlike sign-in this fails
 * closed: with no limiter bound, or one that errors, nobody can book (adapted from Mailflare 53707489).
 */
export async function allowBookingAttempt(env: CloudflareEnv, request: Request): Promise<boolean> {
	if (!env.BOOKING_RATE_LIMIT) {
		log.warn("booking.rate_limiter_missing");
		return false;
	}
	const ip = request.headers.get("cf-connecting-ip")?.trim() || "unknown";
	try {
		return (await env.BOOKING_RATE_LIMIT.limit({ key: ip })).success;
	} catch (error) {
		log.warn("booking.rate_limiter_failed", { error });
		return false;
	}
}
