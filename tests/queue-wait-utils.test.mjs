import assert from "node:assert/strict";
import test from "node:test";
import { bundleModules } from "./support/modules-bundle.mjs";

const { nextRoundDelaySeconds, SEND_WAIT_LIMIT_MS, RECEIVE_WAIT_LIMIT_MS } = await bundleModules(
	"kite-queue-wait-utils-",
	[["nextRoundDelaySeconds, SEND_WAIT_LIMIT_MS, RECEIVE_WAIT_LIMIT_MS", "src/lib/email/queue-wait-utils.ts"]],
);
const MINUTE = 60_000;
/** How long the daily sweep keeps a raw message nobody uses (raw-sweeper-utils.ts). */
const RAW_KEPT_MS = 7 * 24 * 60 * MINUTE;

test("the wait between rounds grows with the outage, from five minutes to an hour", () => {
	assert.equal(nextRoundDelaySeconds(-MINUTE), 300);
	assert.equal(nextRoundDelaySeconds(0), 300);
	assert.equal(nextRoundDelaySeconds(20 * MINUTE), 300);
	assert.equal(nextRoundDelaySeconds(60 * MINUTE), 900);
	assert.equal(nextRoundDelaySeconds(60 * MINUTE + 1), 901);
	assert.equal(nextRoundDelaySeconds(240 * MINUTE), 3600);
	assert.equal(nextRoundDelaySeconds(RECEIVE_WAIT_LIMIT_MS), 3600);
});

test("received mail is given up while its raw message is still kept, a send much sooner", () => {
	assert.ok(RECEIVE_WAIT_LIMIT_MS + 3600_000 < RAW_KEPT_MS);
	assert.ok(SEND_WAIT_LIMIT_MS < RECEIVE_WAIT_LIMIT_MS);
});
