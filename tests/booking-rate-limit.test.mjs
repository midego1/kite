import assert from "node:assert/strict";
import test from "node:test";
import { bundleModules } from "./support/modules-bundle.mjs";

/** Public booking fails closed: no limiter, or one that errors, books nothing (adapted from Mailflare 53707489). */
const { allowBookingAttempt } = await bundleModules("kite-booking-rate-limit-", [
	["allowBookingAttempt", "src/lib/booking/rate-limit.ts"],
]);

const request = (ip = "203.0.113.7") =>
	new Request("https://kite.test/api/public/booking/evt", { method: "POST", headers: { "cf-connecting-ip": ip } });

test("a missing limiter refuses the booking", async () => {
	assert.equal(await allowBookingAttempt({}, request()), false);
});

test("a failing limiter refuses the booking", async () => {
	const env = { BOOKING_RATE_LIMIT: { limit: async () => Promise.reject(new Error("down")) } };
	assert.equal(await allowBookingAttempt(env, request()), false);
});

test("the limiter's answer decides, keyed by the client address", async () => {
	const keys = [];
	const env = {
		BOOKING_RATE_LIMIT: {
			limit: async ({ key }) => {
				keys.push(key);
				return { success: keys.length < 2 };
			},
		},
	};
	assert.equal(await allowBookingAttempt(env, request()), true);
	assert.equal(await allowBookingAttempt(env, request()), false);
	assert.deepEqual(keys, ["203.0.113.7", "203.0.113.7"]);
});
