import assert from "node:assert/strict";
import test from "node:test";
import { app, DAY, HOUR, MINUTE, outageFixture, waitingSend } from "./support/storage-outage.mjs";

/** Everything that may send, stop or give up on one waiting mail, at the same moment and in many orders. */
/** Starts everything together, each a few turns of the event loop later: the same for a seed, so it can be repeated. */
function together(actions, seed) {
	let value = seed;
	const next = () => (value = (value * 48271) % 2147483647) / 2147483647;
	next();
	return Promise.all(
		actions.map(async (run) => {
			for (let turns = Math.floor(next() * 30); turns > 0; turns--) await new Promise(setImmediate);
			return run();
		}),
	);
}

test("late queue messages, the cron, Send now, undo and Edit and resend at one moment send at most one mail", async (t) => {
	const ends = new Set();
	for (let seed = 1; seed <= 40; seed++) {
		await t.test(`order ${seed}`, async (t) => {
			const kite = await outageFixture(t);
			const mail = await waitingSend(kite);
			const [late] = kite.waiting;
			kite.setOutage("blocked");
			await kite.advance(5 * MINUTE);
			kite.setOutage(null);
			// Half of them at the moment the cron gives up on it.
			t.mock.timers.setTime(Date.now() + (seed % 2 ? 0 : 25 * HOUR));
			const [chained] = kite.waiting.splice(0);
			const undo = () => kite.post(app.undoRoute, { messageId: mail.messageId });
			const editAndResend = async () => {
				const undone = await undo();
				if (undone.status !== 200) return;
				const { messageId: draftId } = mail;
				const draft = { from: "owner@example.com", to: "to@example.net", subject: "Edited", text: "Hi" };
				assert.equal((await kite.post(app.sendRoute, { ...draft, mailboxId: "mbx", draftId })).status, 200);
			};
			const actions = [
				() => kite.consume({ ...late, attempts: 1 }),
				() => kite.consume({ ...chained, attempts: 4 }),
				() => kite.cron(),
				() => kite.post(app.sendNowRoute, {}, { messageId: mail.messageId }),
				// Undo takes back a failed mail too, so some rounds leave it out.
				...(seed % 4 === 0 ? [] : [seed % 3 ? editAndResend : undo]),
			];
			await together(actions, seed);
			await kite.advance(2 * DAY, { cronEvery: 20 * HOUR });
			const sent = kite.state.sent.map(({ subject }) => subject);
			assert.ok(sent.length <= 1, `went out: ${sent}`);
			const end = mail.message();
			assert.ok(["sent", "draft", "failed"].includes(end), end);
			assert.equal(sent.includes("Later"), end === "sent", `${end}, went out: ${sent}`);
			ends.add(sent[0] ?? end);
		});
	}
	// The orders really end differently, so the race is on.
	assert.deepEqual([...ends].sort(), ["Edited", "Later", "draft", "failed"]);
});
