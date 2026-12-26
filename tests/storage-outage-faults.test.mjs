import assert from "node:assert/strict";
import test from "node:test";
import {
	app,
	DAY,
	failDatabaseOnce,
	HOUR,
	MINUTE,
	outageFixture,
	receive,
	waitingSend,
} from "./support/storage-outage.mjs";

/** Runs `scenario` once per statement the database can fail at, before it runs and after it did. */
async function atEveryFault(t, scenario) {
	let runs = 0;
	for (const when of ["before", "after"]) {
		for (let nth = 1; ; nth++) {
			let reached;
			await t.test(`statement ${nth}, ${when}`, async (t) => {
				const kite = await outageFixture(t);
				reached = await scenario(t, kite, () => failDatabaseOnce(t, kite.database, nth, when));
			});
			if (!reached) break;
			runs++;
		}
	}
	assert.ok(runs > 10, `only ${runs} faults`);
}

test("a waiting mail goes out at most once whichever statement of its delivery fails, and never waits for ever", async (t) => {
	await atEveryFault(t, async (t, kite, fail) => {
		const mail = await waitingSend(kite);
		const [message] = kite.waiting.splice(0);
		t.mock.timers.setTime(message.at);
		const fault = fail();
		await kite.consume(message);
		fault.restore();
		await kite.advance(DAY + 2 * HOUR, { cronEvery: 13 * HOUR });
		const stuck = mail.job().status === "sending";
		assert.ok(kite.state.sent.length <= 1);
		if (stuck) {
			// Claimed and cut off: whether it went out is not known, so Kite never repeats it; its author decides.
			const [row] = kite.all("SELECT id, status, user_id AS userId FROM messages");
			const states = await app.loadSendStates(app.getDb(kite.env), [{ ...row, createdAt: new Date() }], "owner");
			if (row.status === "queued") assert.ok(states.get(row.id).stuckMinutes > 10);
		} else assert.equal(kite.state.sent.length, mail.message() === "sent" ? 1 : 0, mail.message());
		return fault.reached();
	});
});

test("a send that could not be stored whole leaves nothing that waits for ever, whichever statement fails", async (t) => {
	await atEveryFault(t, async (t, kite, fail) => {
		const fault = fail();
		const result = await waitingSend(kite).catch(() => null);
		fault.restore();
		const orphans = "SELECT id FROM messages WHERE id NOT IN (SELECT message_id FROM outbound_jobs)";
		assert.deepEqual(kite.all(orphans), []);
		await kite.advance(DAY + 2 * HOUR, { cronEvery: 13 * HOUR });
		assert.equal(kite.state.sent.length, result ? 1 : 0);
		assert.deepEqual(kite.all("SELECT id FROM messages WHERE status = 'queued'"), []);
		return fault.reached();
	});
});

test("an immediate send that could not be stored leaves nothing, also when only the answer was lost", async (t) => {
	await atEveryFault(t, async (t, kite, fail) => {
		const fault = fail();
		const result = await waitingSend(kite, { scheduledAt: undefined }).catch(() => null);
		fault.restore();
		if (!result && kite.state.sent.length === 0)
			assert.deepEqual(kite.all("SELECT id FROM messages WHERE status = 'queued'"), []);
		assert.ok(kite.state.sent.length <= 1);
		return fault.reached();
	});
});

test("received mail is delivered once and whole, whichever statement of its delivery fails", async (t) => {
	await atEveryFault(t, async (t, kite, fail) => {
		await receive(kite);
		const [message] = kite.waiting.splice(0);
		const fault = fail();
		await kite.consume(message);
		fault.restore();
		await kite.advance(HOUR, { cronEvery: HOUR });
		assert.equal(kite.all("SELECT id FROM messages").length, 1);
		assert.equal(kite.all("SELECT id FROM message_attachments").length, 1);
		return fault.reached();
	});
});

test("a request to the assistant is answered at most once, whichever statement fails", async (t) => {
	await atEveryFault(t, async (t, kite, fail) => {
		await receive(kite, { to: "assistant@example.com", from: "owner@example.com" });
		const fault = fail();
		await kite.advance(MINUTE);
		fault.restore();
		await kite.advance(HOUR, { cronEvery: HOUR });
		assert.ok(kite.state.sent.length <= 1);
		return fault.reached();
	});
});
