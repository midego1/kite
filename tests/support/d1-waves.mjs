/**
 * Counts the database round trips a piece of code makes. Every statement and batch on the wrapped D1 stand-in is
 * held for `latency` milliseconds, as a call to D1 takes a round trip.
 *
 * - `roundTrips`: the longest chain of calls each issued after the one before it had answered. A call's depth is one
 *   more than the deepest call that had finished when it was issued, so one run can only overstate the chain: a
 *   call issued late because of slow work that is not a database call (a busy CI machine) looks like it waited for
 *   whatever finished meanwhile. It can never understate it, since a call that waits for another is issued after
 *   that one answers. `measure` therefore runs the work `runs` times and keeps the run with the fewest round trips,
 *   which a slow moment cannot inflate unless it hits every run.
 * - `waves`: the audit's measure, a new wave whenever a call is issued while none is in flight. It undercounts when
 *   a call that waited for one answer starts while an unrelated call is still in flight.
 */
export function countWaves(database, { latency = 20, runs = 3 } = {}) {
	let inFlight = 0;
	let waves = 0;
	let calls = 0;
	let finishedDepth = 0;
	let roundTrips = 0;
	const log = [];
	const held = async (sql, run) => {
		if (inFlight === 0) waves += 1;
		inFlight += 1;
		calls += 1;
		const depth = finishedDepth + 1;
		roundTrips = Math.max(roundTrips, depth);
		log.push({ depth, sql: sql.replace(/\s+/g, " ") });
		try {
			await new Promise((resolve) => setTimeout(resolve, latency));
			return await run();
		} finally {
			inFlight -= 1;
			finishedDepth = Math.max(finishedDepth, depth);
		}
	};
	const statement = (target, sql) =>
		new Proxy(target, {
			get(object, key) {
				const value = Reflect.get(object, key);
				if (key === "bind") return (...values) => statement(value.apply(object, values), sql);
				if (key === "first" || key === "all" || key === "run" || key === "raw")
					return (...args) => held(sql, () => value.apply(object, args));
				return typeof value === "function" ? value.bind(object) : value;
			},
		});
	const traced = new Proxy(database, {
		get(object, key) {
			const value = Reflect.get(object, key);
			if (key === "prepare") return (sql) => statement(value.call(object, sql), sql);
			if (key === "batch") return (statements) => held("batch", () => value.call(object, statements));
			if (key === "withSession") return () => traced;
			return typeof value === "function" ? value.bind(object) : value;
		},
	});
	const settle = async () => {
		// Calls a previous request left running (reads it no longer needed once it had decided) end first.
		while (inFlight > 0) await new Promise((resolve) => setTimeout(resolve, latency));
	};
	const once = async (work) => {
		await settle();
		waves = 0;
		calls = 0;
		finishedDepth = 0;
		roundTrips = 0;
		log.length = 0;
		const result = await work();
		return { roundTrips, waves, calls, log: [...log], result };
	};
	return {
		database: traced,
		/**
		 * Runs `work` (a read: it runs `runs` times) and answers its round trips, waves and calls, with each
		 * statement's depth, from the run with the fewest round trips.
		 */
		async measure(work) {
			let best = null;
			for (let run = 0; run < runs; run++) {
				const measured = await once(work);
				if (!best || measured.roundTrips < best.roundTrips) best = measured;
			}
			return best;
		},
	};
}
