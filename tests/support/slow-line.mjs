import assert from "node:assert/strict";
import { lib, MINUTE } from "./backup-outage.mjs";

/**
 * A server with a slow line, on a clock that the test puts forward (`fixture` with `clock`). `files` are the storage
 * keys that go over the line, by the minutes each needs with the line to itself; those under way at the same time share
 * it. `Infinity` for one that never comes, and `silent` for ones that come all at once at their end.
 */
const onDisk = () => process.getActiveResourcesInfo().some((name) => name === "CloseReq" || name.startsWith("FSReq"));
/** Until the server has done all it can do at this moment: the clock never runs ahead of the disk. */
async function settle() {
	for (let still = 0; still < 5; still = onDisk() ? 0 : still + 1) await new Promise(setImmediate);
}

const STEP_MS = 15_000;

export function slowLine(kite, files, { silent = false } = {}) {
	const transfers = new Set();
	/** For each file: how often it was begun, and how many of those were ever under way together. */
	const begun = new Map();
	const together = new Map();
	kite.answer.get = async (object, key, options) => {
		const needs = files.get(key);
		if (!object || options?.range || needs === undefined) return object;
		const bytes = new Uint8Array(await object.arrayBuffer());
		const body = () => {
			const transfer = { key, done: 0, sent: 0 };
			return new ReadableStream(
				{
					start(controller) {
						transfer.move = (ms) => {
							transfer.done += ms / (needs * MINUTE);
							const come = transfer.done >= 1 ? bytes.length : silent ? 0 : Math.floor(transfer.done * bytes.length);
							if (come > transfer.sent) controller.enqueue(bytes.slice(transfer.sent, come));
							transfer.sent = come;
							if (come < bytes.length) return;
							controller.close();
							transfers.delete(transfer);
						};
						transfers.add(transfer);
						begun.set(key, (begun.get(key) ?? 0) + 1);
						const now = [...transfers].filter((other) => other.key === key).length;
						together.set(key, Math.max(together.get(key) ?? 0, now));
					},
					cancel: () => transfers.delete(transfer),
				},
				{ highWaterMark: 0 },
			);
		};
		let opened;
		return Object.create(object, { body: { get: () => (opened ??= body()) } });
	};
	return {
		begun,
		together,
		/** The worker that had them is gone. */
		cut: () => transfers.clear(),
		pass(ms) {
			const sharing = transfers.size;
			for (const transfer of [...transfers]) transfer.move(ms / sharing);
		},
	};
}

/**
 * Hands over what the queue holds until it is empty, `places` at a time as the queue of a self-hosted server does, with
 * the five-minute check in between. With `endsAfter` one at a time, and each ends by then with all it does, as on
 * Cloudflare, where a message that ended four deliveries is dropped (`kite.again`). Answers how long the longest delivery kept its place, and how long it all took, in minutes.
 */
export async function run(t, kite, line, { places = 5, endsAfter = Infinity } = {}) {
	const { queue } = kite;
	const start = Date.now();
	const running = new Set();
	let longest = 0;
	let checked = Date.now();
	while (queue.length || running.size) {
		assert.ok(Date.now() - start < 48 * 60 * MINUTE, "still busy after two days");
		queue.sort((a, b) => a.due - b.due);
		while (running.size < (endsAfter < Infinity ? 1 : places) && queue[0]?.due <= Date.now()) {
			const message = queue.shift();
			const delivery = { message, since: Date.now() };
			running.add(delivery);
			kite.handle(message.body, kite.lastOf(message)).then(
				() => running.delete(delivery),
				(error) => (delivery.error = error),
			);
		}
		await settle();
		for (const delivery of running) {
			if (delivery.error) throw delivery.error;
			longest = Math.max(longest, Date.now() - delivery.since);
			if (Date.now() - delivery.since < endsAfter) continue;
			line.cut();
			running.delete(delivery);
			kite.again(delivery.message);
		}
		if (!queue.length && !running.size) break;
		const next = running.size ? STEP_MS : Math.max(1, queue[0]?.due - Date.now() || 1);
		t.mock.timers.tick(next);
		line.pass(next);
		if (Date.now() - checked < 5 * MINUTE) continue;
		checked = Date.now();
		await lib.failStaleBackups(kite.env);
	}
	return { longest: longest / MINUTE, took: (Date.now() - start) / MINUTE };
}
