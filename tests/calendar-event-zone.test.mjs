import assert from "node:assert/strict";
import test from "node:test";
import { bundleModules } from "./support/modules-bundle.mjs";

// The viewer's time zone is the process's here, since there is no stored choice. Tokyo has no daylight saving time,
// so anything that moves below moved because of the series' own zone.
process.env.TZ = "Asia/Tokyo";

const calendar = "src/app/(calendar)/calendar";
const {
	expandCalendarEvents,
	nextCalendarOccurrence,
	calendarTimeZone,
	editorSave,
	timeChangeSave,
	eventForm,
	expandToolEvents,
} = await bundleModules("kite-calendar-event-zone-", [
	["expandCalendarEvents, nextCalendarOccurrence, calendarTimeZone", `${calendar}/utils.ts`],
	["editorSave, timeChangeSave, eventForm", `${calendar}/event-form-utils.ts`],
	["expandToolEvents", "src/lib/calendar/tool-occurrences.ts"],
]);

/** A stored row as `GET /api/calendar/events` answers it. */
const series = (overrides = {}) => ({
	id: "standup",
	title: "Standup",
	description: "",
	location: "",
	attendees: "[]",
	color: "blue",
	// Monday 1 March 2027, 09:00 in New York (EST). New York moves to EDT on Sunday 14 March.
	startsAt: "2027-03-01T14:00:00.000Z",
	endsAt: "2027-03-01T14:30:00.000Z",
	repeat: "weekly",
	repeatDays: "[]",
	repeatAnchorDay: null,
	repeatUntil: null,
	excludedOccurrences: "[]",
	timeZone: "America/New_York",
	...overrides,
});

/** The same row as the server reads it, for the feed's and the tools' expansion. */
const serverRow = (row) => ({
	...row,
	startsAt: new Date(row.startsAt),
	endsAt: new Date(row.endsAt),
	repeatUntil: row.repeatUntil ? new Date(row.repeatUntil) : null,
});

const MARCH = [new Date("2027-03-01T00:00:00Z"), new Date("2027-04-01T00:00:00Z")];
const starts = (events) => events.map((event) => event.startsAt);
const nextTask = () => new Promise((resolve) => setTimeout(resolve, 0));

test("a weekly series keeps its local time across its zone's daylight saving change, seen from another zone", () => {
	const events = expandCalendarEvents([series()], ...MARCH);
	assert.deepEqual(starts(events), [
		"2027-03-01T14:00:00.000Z",
		"2027-03-08T14:00:00.000Z",
		// 09:00 EDT from here on: an hour earlier in UTC and in Tokyo, the same in New York.
		"2027-03-15T13:00:00.000Z",
		"2027-03-22T13:00:00.000Z",
		"2027-03-29T13:00:00.000Z",
	]);
	assert.ok(events.every((event) => event.endsAt === new Date(Date.parse(event.startsAt) + 30 * 60_000).toISOString()));
	assert.deepEqual(starts(events), starts(expandToolEvents([serverRow(series())], ...MARCH)));
});

test("the grid draws every repeat the way the feed, the tools and the apps do", async (t) => {
	const rows = [
		series(),
		// Weekdays at 20:00 in New York, which is already the next day in UTC and in Tokyo: the days are New York's.
		series({
			id: "evening",
			repeat: "weekdays",
			repeatDays: "[1,2,3,4,5]",
			startsAt: "2027-03-02T01:00:00.000Z",
			endsAt: "2027-03-02T02:00:00.000Z",
		}),
		series({
			id: "daily",
			repeat: "daily",
			startsAt: "2027-03-10T23:30:00.000Z",
			endsAt: "2027-03-11T00:15:00.000Z",
		}),
		// The 31st, at 08:00 in Amsterdam, which changes on 28 March, two weeks after New York.
		series({
			id: "monthly",
			repeat: "monthly",
			repeatAnchorDay: 31,
			startsAt: "2027-01-31T07:00:00.000Z",
			endsAt: "2027-01-31T08:00:00.000Z",
			timeZone: "Europe/Amsterdam",
		}),
		series({ id: "skipped", excludedOccurrences: JSON.stringify(["2027-03-15T13:00:00.000Z"]) }),
		series({ id: "ended", repeatUntil: "2027-03-20T00:00:00.000Z" }),
	];
	const range = [new Date("2027-02-20T00:00:00Z"), new Date("2027-06-01T00:00:00Z")];
	const server = (list) => starts(expandToolEvents(list.map(serverRow), ...range, 5000));
	for (const viewer of ["Asia/Tokyo", "Europe/Amsterdam", "America/Los_Angeles", "UTC"]) {
		await t.test(viewer, async () => {
			process.env.TZ = viewer;
			await nextTask();
			for (const row of rows)
				assert.deepEqual(starts(expandCalendarEvents([row], ...range)), server([row]), `${row.id} from ${viewer}`);
		});
	}
	process.env.TZ = "Asia/Tokyo";
	await nextTask();
	const evening = expandCalendarEvents([rows[1]], new Date("2027-03-01T00:00:00Z"), new Date("2027-03-08T00:00:00Z"));
	assert.equal(evening.length, 5, "Monday to Friday in New York");
	const monthly = expandCalendarEvents([rows[3]], ...range);
	assert.deepEqual(starts(monthly), [
		"2027-02-28T07:00:00.000Z",
		"2027-03-31T06:00:00.000Z",
		"2027-04-30T06:00:00.000Z",
		"2027-05-31T06:00:00.000Z",
	]);
});

test("a series without a zone of its own, or with one the runtime does not know, repeats in the viewer's", async () => {
	process.env.TZ = "Europe/Amsterdam";
	await nextTask();
	try {
		for (const timeZone of [null, undefined, "", "Mars/Olympus_Mons"]) {
			const row = series({ timeZone, startsAt: "2027-03-22T08:00:00.000Z", endsAt: "2027-03-22T09:00:00.000Z" });
			assert.equal(calendarTimeZone(row), "Europe/Amsterdam");
			assert.deepEqual(
				starts(expandCalendarEvents([row], new Date("2027-03-20T00:00:00Z"), new Date("2027-04-06T00:00:00Z"))),
				["2027-03-22T08:00:00.000Z", "2027-03-29T07:00:00.000Z", "2027-04-05T07:00:00.000Z"],
				String(timeZone),
			);
		}
		assert.equal(calendarTimeZone(null), "Europe/Amsterdam");
		assert.equal(calendarTimeZone(series({ timeZone: "US/Eastern" })), "America/New_York");
	} finally {
		process.env.TZ = "Asia/Tokyo";
		await nextTask();
	}
});

test("the next occurrence and a save from the grid stay in the series' zone", () => {
	const row = series();
	assert.equal(
		nextCalendarOccurrence(row, new Date("2027-03-10T00:00:00Z"))?.toISOString(),
		"2027-03-15T13:00:00.000Z",
	);
	const sender = { id: "box", localPart: "owner", hostname: "example.com" };
	const now = new Date("2027-03-20T00:00:00Z");
	// Drag the 22 March occurrence an hour later: 10:00 in New York from then on, saved in New York's zone.
	const [occurrence] = expandCalendarEvents([row], new Date("2027-03-22T00:00:00Z"), new Date("2027-03-23T00:00:00Z"));
	const dragged = timeChangeSave(
		occurrence,
		new Date("2027-03-22T14:00:00.000Z"),
		new Date("2027-03-22T14:30:00.000Z"),
		sender,
		now,
	);
	assert.equal(dragged.body.startsAt, "2027-03-22T14:00:00.000Z");
	assert.equal(dragged.body.timeZone, "America/New_York");
	// Renaming it from Tokyo neither moves it nor takes it into Tokyo's zone.
	const renamed = editorSave(occurrence, { ...eventForm(occurrence), title: "Daily standup" }, sender, now);
	assert.equal(renamed.body.startsAt, "2027-03-22T13:00:00.000Z");
	assert.equal(renamed.body.timeZone, "America/New_York");
	// A new event repeats in the viewer's zone.
	const fresh = editorSave(null, { ...eventForm(occurrence), title: "Lunch" }, sender, now);
	assert.equal(fresh.body.timeZone, "Asia/Tokyo");
});

test("a monthly series moved from another zone keeps or changes its day by the date in its own zone", () => {
	const sender = { id: "box", localPart: "owner", hostname: "example.com" };
	const now = new Date("2027-01-20T00:00:00Z");
	const occurrenceOn = (row, day) =>
		expandCalendarEvents(
			[row],
			new Date(`${day}T00:00:00Z`),
			new Date(Date.parse(`${day}T00:00:00Z`) + 2 * 86_400_000),
		)[0];
	const later = (occurrence, hours) => [
		new Date(Date.parse(occurrence.startsAt) + hours * 3_600_000),
		new Date(Date.parse(occurrence.endsAt) + hours * 3_600_000),
	];

	// The 31st at 20:00 in New York is 09:00 on the 1st in Tokyo. Six hours later is still the 1st in Tokyo, but in
	// New York the event has moved from the 31st to the 1st, so it repeats on the 1st from then on.
	const evening = series({
		id: "evening-monthly",
		repeat: "monthly",
		repeatAnchorDay: 31,
		startsAt: "2027-02-01T01:00:00.000Z",
		endsAt: "2027-02-01T01:30:00.000Z",
	});
	const march = occurrenceOn(evening, "2027-03-31");
	assert.equal(march.startsAt, "2027-04-01T00:00:00.000Z");
	const dragged = timeChangeSave(march, ...later(march, 6), sender, now);
	assert.equal(dragged.body.repeatAnchorDay, 1);
	assert.equal(dragged.body.timeZone, "America/New_York");
	// The same move typed in the editor (Tokyo's 15:00 on 1 April).
	const typed = editorSave(
		march,
		{ ...eventForm(march), startsAt: "2027-04-01T15:00", endsAt: "2027-04-01T15:30" },
		sender,
		now,
	);
	assert.equal(typed.body.repeatAnchorDay, 1);

	// The other way round: the 31st at 09:00 in New York falls on the 28th in February. Two hours later is the 1st of
	// March in Tokyo but still the 28th in New York, so the series keeps repeating on the 31st.
	const morning = series({
		id: "morning-monthly",
		repeat: "monthly",
		repeatAnchorDay: 31,
		startsAt: "2027-01-31T14:00:00.000Z",
		endsAt: "2027-01-31T14:30:00.000Z",
	});
	const february = occurrenceOn(morning, "2027-02-28");
	assert.equal(february.startsAt, "2027-02-28T14:00:00.000Z");
	assert.equal(timeChangeSave(february, ...later(february, 2), sender, now).body.repeatAnchorDay, 31);
	const typedBack = editorSave(
		february,
		{ ...eventForm(february), startsAt: "2027-03-01T01:00", endsAt: "2027-03-01T01:30" },
		sender,
		now,
	);
	assert.equal(typedBack.body.repeatAnchorDay, 31);
});

test("a one-off made repeating from another zone repeats in the viewer's", () => {
	const sender = { id: "box", localPart: "owner", hostname: "example.com" };
	const once = series({ id: "once", repeat: "none" });
	const { body } = editorSave(once, { ...eventForm(once), repeat: "weekly" }, sender, new Date("2027-02-20T00:00:00Z"));
	assert.equal(body.repeat, "weekly");
	assert.equal(body.timeZone, "Asia/Tokyo");
});
