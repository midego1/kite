#!/usr/bin/env node
// Writes apps/macos/crates/kite-core/tests/fixtures/calendar-occurrences.json: the occurrences the web's own
// `expandToolEvents` (src/lib/calendar/tool-occurrences.ts) gives for series around clock changes, month days 29 to
// 31, excluded occurrences and end dates, so the Mac app's port (`kite_core::calendar::expand`, decision 20 of
// docs/macos-app/PLAN.md) is tested against the web's answers. Run it after changing the web's repeat rules:
//
//   node apps/macos/scripts/gen-calendar-fixtures.mjs           write the fixtures
//   node apps/macos/scripts/gen-calendar-fixtures.mjs --check   exit 1 when they are not what the web's code gives
//
// tests/mac-app-checks.test.mjs runs the check, so a web pull request that changes the rules without regenerating
// the fixtures fails there, and `cargo test` fails when the port no longer agrees with them.
//
// Node built-ins only: the TypeScript sources run through Node's type stripping, with `@/` and extensionless
// imports resolved here. The fixtures hold rows as the server sends them (ISO dates, lists as JSON text).

import { readFileSync, writeFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { dirname, join, relative } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "../../..");
const TARGET = join(root, "apps/macos/crates/kite-core/tests/fixtures/calendar-occurrences.json");

registerHooks({
	resolve(specifier, context, nextResolve) {
		const mapped = specifier.startsWith("@/") ? pathToFileURL(join(root, "src", specifier.slice(2))).href : specifier;
		try {
			return nextResolve(mapped, context);
		} catch (error) {
			if (/^(\.|file:)/.test(mapped) && !/\.[cm]?[jt]sx?$/.test(mapped)) return nextResolve(`${mapped}.ts`, context);
			throw error;
		}
	},
});

const { expandToolEvents } = await import(pathToFileURL(join(root, "src/lib/calendar/tool-occurrences.ts")).href);

let serial = 0;

/** A server row with the defaults of `calendar_events`. */
function row(fields) {
	serial += 1;
	return {
		id: fields.id ?? `event-${serial}`,
		userId: "user-1",
		mailboxId: null,
		title: fields.title ?? `Event ${serial}`,
		description: "",
		location: "",
		attendees: "[]",
		color: "blue",
		repeat: "none",
		repeatDays: "[]",
		repeatAnchorDay: null,
		repeatUntil: null,
		excludedOccurrences: "[]",
		timeZone: null,
		icalUid: null,
		icalSequence: null,
		organizer: null,
		sourceMessageId: null,
		status: "confirmed",
		createdAt: "2026-01-01T00:00:00.000Z",
		updatedAt: "2026-01-01T00:00:00.000Z",
		...fields,
	};
}

/** The row as Drizzle hands it to `expandToolEvents`: dates as `Date`s. */
function toEventRow(server) {
	const date = (value) => (value === null ? null : new Date(value));
	return {
		...server,
		repeatUntil: date(server.repeatUntil),
		startsAt: date(server.startsAt),
		endsAt: date(server.endsAt),
		createdAt: date(server.createdAt),
		updatedAt: date(server.updatedAt),
	};
}

const ms = (iso) => Date.parse(iso);

/** Every case: a name, its rows, the range and the cap. */
function cases() {
	serial = 0;
	return [
		{
			name: "single events: inside, touching the start, touching the end, outside",
			events: [
				row({ startsAt: "2026-06-10T09:00:00.000Z", endsAt: "2026-06-10T10:00:00.000Z" }),
				row({ startsAt: "2026-06-07T23:00:00.000Z", endsAt: "2026-06-08T00:00:00.000Z" }),
				row({ startsAt: "2026-06-15T00:00:00.000Z", endsAt: "2026-06-15T01:00:00.000Z" }),
				row({ startsAt: "2026-06-07T22:00:00.000Z", endsAt: "2026-06-08T00:00:01.000Z" }),
				row({ startsAt: "2026-07-01T09:00:00.000Z", endsAt: "2026-07-01T10:00:00.000Z" }),
			],
			start: "2026-06-08T00:00:00.000Z",
			end: "2026-06-15T00:00:00.000Z",
		},
		{
			name: "a single event excluded or past its end date is left out",
			events: [
				row({
					startsAt: "2026-06-10T09:00:00.000Z",
					endsAt: "2026-06-10T10:00:00.000Z",
					excludedOccurrences: JSON.stringify([ms("2026-06-10T09:00:00.000Z")]),
				}),
				row({
					startsAt: "2026-06-11T09:00:00.000Z",
					endsAt: "2026-06-11T10:00:00.000Z",
					repeatUntil: "2026-06-11T09:00:00.000Z",
				}),
			],
			start: "2026-06-08T00:00:00.000Z",
			end: "2026-06-15T00:00:00.000Z",
		},
		{
			name: "daily at 09:00 in Amsterdam across the spring change",
			events: [
				row({
					repeat: "daily",
					timeZone: "Europe/Amsterdam",
					startsAt: "2026-03-20T08:00:00.000Z",
					endsAt: "2026-03-20T08:30:00.000Z",
				}),
			],
			start: "2026-03-26T00:00:00.000Z",
			end: "2026-04-02T00:00:00.000Z",
		},
		{
			name: "weekly at 10:00 in New York across the autumn change",
			events: [
				row({
					repeat: "weekly",
					timeZone: "America/New_York",
					startsAt: "2026-10-01T14:00:00.000Z",
					endsAt: "2026-10-01T15:00:00.000Z",
				}),
			],
			start: "2026-10-20T00:00:00.000Z",
			end: "2026-11-20T00:00:00.000Z",
		},
		{
			name: "daily at 02:30 in Amsterdam: the skipped hour moves forward",
			events: [
				row({
					repeat: "daily",
					timeZone: "Europe/Amsterdam",
					startsAt: "2026-03-25T01:30:00.000Z",
					endsAt: "2026-03-25T02:00:00.000Z",
				}),
			],
			start: "2026-03-27T00:00:00.000Z",
			end: "2026-04-01T00:00:00.000Z",
		},
		{
			name: "daily at 02:30 in Amsterdam: the repeated hour takes the earlier",
			events: [
				row({
					repeat: "daily",
					timeZone: "Europe/Amsterdam",
					startsAt: "2026-10-20T00:30:00.000Z",
					endsAt: "2026-10-20T01:30:00.000Z",
				}),
			],
			start: "2026-10-23T00:00:00.000Z",
			end: "2026-10-28T00:00:00.000Z",
		},
		{
			name: "monthly on the 31st falls on each month's last day",
			events: [
				row({
					repeat: "monthly",
					timeZone: "Europe/Amsterdam",
					startsAt: "2027-01-31T09:00:00.000Z",
					endsAt: "2027-01-31T10:00:00.000Z",
				}),
			],
			start: "2027-01-01T00:00:00.000Z",
			end: "2028-01-01T00:00:00.000Z",
		},
		{
			name: "monthly on the 29th and 30th through a leap February",
			events: [
				row({
					repeat: "monthly",
					timeZone: "UTC",
					startsAt: "2027-12-29T12:00:00.000Z",
					endsAt: "2027-12-29T13:00:00.000Z",
				}),
				row({
					repeat: "monthly",
					timeZone: "America/New_York",
					startsAt: "2027-11-30T15:00:00.000Z",
					endsAt: "2027-11-30T16:00:00.000Z",
				}),
			],
			start: "2028-01-15T00:00:00.000Z",
			end: "2028-05-01T00:00:00.000Z",
		},
		{
			name: "monthly with an anchor day after a short month",
			events: [
				row({
					repeat: "monthly",
					repeatAnchorDay: 31,
					timeZone: "Australia/Sydney",
					startsAt: "2026-04-29T23:00:00.000Z",
					endsAt: "2026-04-30T00:00:00.000Z",
				}),
			],
			start: "2026-05-01T00:00:00.000Z",
			end: "2026-12-01T00:00:00.000Z",
		},
		{
			name: "monthly with anchor day 0 counts back from the first",
			events: [
				row({
					repeat: "monthly",
					repeatAnchorDay: 0,
					startsAt: "2026-01-15T09:00:00.000Z",
					endsAt: "2026-01-15T09:30:00.000Z",
				}),
			],
			start: "2026-01-01T00:00:00.000Z",
			end: "2026-06-01T00:00:00.000Z",
		},
		{
			name: "weekdays Monday, Wednesday and Friday late in the evening in Sydney",
			events: [
				row({
					repeat: "weekdays",
					repeatDays: "[1,3,5]",
					timeZone: "Australia/Sydney",
					startsAt: "2026-03-30T12:30:00.000Z",
					endsAt: "2026-03-30T13:00:00.000Z",
				}),
			],
			start: "2026-03-30T00:00:00.000Z",
			end: "2026-04-14T00:00:00.000Z",
		},
		{
			name: "weekdays without days has no occurrence, not even its first",
			events: [
				row({
					repeat: "weekdays",
					timeZone: "Europe/Amsterdam",
					startsAt: "2026-06-01T07:00:00.000Z",
					endsAt: "2026-06-01T08:00:00.000Z",
				}),
			],
			start: "2026-05-30T00:00:00.000Z",
			end: "2026-06-10T00:00:00.000Z",
		},
		{
			name: "excluded occurrences are skipped",
			events: [
				row({
					repeat: "daily",
					timeZone: "Europe/Amsterdam",
					startsAt: "2026-06-01T07:00:00.000Z",
					endsAt: "2026-06-01T08:00:00.000Z",
					excludedOccurrences: JSON.stringify([ms("2026-06-03T07:00:00.000Z"), ms("2026-06-05T07:00:00.000Z"), 12]),
				}),
			],
			start: "2026-06-01T00:00:00.000Z",
			end: "2026-06-08T00:00:00.000Z",
		},
		{
			name: "an end date stops the series",
			events: [
				row({
					repeat: "weekly",
					timeZone: "Europe/London",
					startsAt: "2026-06-01T07:00:00.000Z",
					endsAt: "2026-06-01T08:00:00.000Z",
					repeatUntil: "2026-06-29T07:00:00.000Z",
				}),
			],
			start: "2026-06-01T00:00:00.000Z",
			end: "2026-08-01T00:00:00.000Z",
		},
		{
			name: "a daily series begun years earlier",
			events: [
				row({
					repeat: "daily",
					timeZone: "America/Los_Angeles",
					startsAt: "2019-03-01T17:00:00.000Z",
					endsAt: "2019-03-01T17:45:00.000Z",
				}),
			],
			start: "2027-03-10T00:00:00.000Z",
			end: "2027-03-17T00:00:00.000Z",
		},
		{
			name: "a weekly series begun before the range, two days long, overlapping the start",
			events: [
				row({
					repeat: "weekly",
					timeZone: "Europe/Berlin",
					startsAt: "2026-01-02T08:00:00.000Z",
					endsAt: "2026-01-04T08:00:00.000Z",
				}),
			],
			start: "2026-02-03T00:00:00.000Z",
			end: "2026-02-24T00:00:00.000Z",
		},
		{
			name: "zones: none, a fixed offset, lower case, and one Intl does not know",
			events: [
				row({ repeat: "daily", startsAt: "2026-03-28T09:00:00.000Z", endsAt: "2026-03-28T09:30:00.000Z" }),
				row({
					repeat: "daily",
					timeZone: "+05:30",
					startsAt: "2026-03-28T04:00:00.000Z",
					endsAt: "2026-03-28T04:30:00.000Z",
				}),
				row({
					repeat: "daily",
					timeZone: "europe/amsterdam",
					startsAt: "2026-03-28T08:00:00.000Z",
					endsAt: "2026-03-28T08:30:00.000Z",
				}),
				row({
					repeat: "daily",
					timeZone: "Mars/Olympus_Mons",
					startsAt: "2026-03-28T10:00:00.000Z",
					endsAt: "2026-03-28T10:30:00.000Z",
				}),
			],
			start: "2026-03-28T00:00:00.000Z",
			end: "2026-03-31T00:00:00.000Z",
		},
		{
			name: "a start with milliseconds keeps them",
			events: [
				row({
					repeat: "weekly",
					timeZone: "Asia/Kolkata",
					startsAt: "2026-05-04T03:30:00.250Z",
					endsAt: "2026-05-04T04:30:00.250Z",
				}),
			],
			start: "2026-05-01T00:00:00.000Z",
			end: "2026-06-01T00:00:00.000Z",
		},
		{
			name: "Santiago skips midnight in September",
			events: [
				row({
					repeat: "daily",
					timeZone: "America/Santiago",
					startsAt: "2026-08-30T04:30:00.000Z",
					endsAt: "2026-08-30T05:30:00.000Z",
				}),
				row({
					repeat: "weekdays",
					repeatDays: "[0,6]",
					timeZone: "America/Santiago",
					startsAt: "2026-08-29T04:15:00.000Z",
					endsAt: "2026-08-29T04:45:00.000Z",
				}),
			],
			start: "2026-09-03T00:00:00.000Z",
			end: "2026-09-10T00:00:00.000Z",
		},
		{
			name: "Lord Howe moves by half an hour",
			events: [
				row({
					repeat: "daily",
					timeZone: "Australia/Lord_Howe",
					startsAt: "2026-09-28T15:15:00.000Z",
					endsAt: "2026-09-28T16:00:00.000Z",
				}),
			],
			start: "2026-10-02T00:00:00.000Z",
			end: "2026-10-07T00:00:00.000Z",
		},
		{
			name: "the cap stops at the first events that fill it",
			events: [
				row({ repeat: "daily", startsAt: "2026-06-03T09:00:00.000Z", endsAt: "2026-06-03T10:00:00.000Z" }),
				row({ repeat: "daily", startsAt: "2026-06-01T08:00:00.000Z", endsAt: "2026-06-01T08:30:00.000Z" }),
				row({ startsAt: "2026-06-01T07:00:00.000Z", endsAt: "2026-06-01T07:30:00.000Z" }),
			],
			start: "2026-06-01T00:00:00.000Z",
			end: "2026-06-30T00:00:00.000Z",
			max: 6,
		},
		{
			name: "occurrences of the same instant keep the events' order",
			events: [
				row({ id: "b", repeat: "weekly", startsAt: "2026-06-01T08:00:00.000Z", endsAt: "2026-06-01T09:00:00.000Z" }),
				row({ id: "a", startsAt: "2026-06-08T08:00:00.000Z", endsAt: "2026-06-08T08:30:00.000Z" }),
				row({ id: "c", repeat: "daily", startsAt: "2026-06-07T08:00:00.000Z", endsAt: "2026-06-07T08:15:00.000Z" }),
			],
			start: "2026-06-07T00:00:00.000Z",
			end: "2026-06-10T00:00:00.000Z",
		},
		{
			name: "a series that starts after the range has nothing in it",
			events: [
				row({ repeat: "daily", startsAt: "2026-07-01T08:00:00.000Z", endsAt: "2026-07-01T09:00:00.000Z" }),
			],
			start: "2026-06-01T00:00:00.000Z",
			end: "2026-07-01T08:00:00.000Z",
		},
		{
			name: "more than 400 steps into the range stop at 400",
			events: [
				row({
					repeat: "daily",
					timeZone: "Europe/Amsterdam",
					startsAt: "2026-01-01T08:00:00.000Z",
					endsAt: "2026-01-01T08:30:00.000Z",
				}),
			],
			start: "2026-01-01T00:00:00.000Z",
			end: "2028-01-01T00:00:00.000Z",
			max: 1000,
		},
	];
}

/** What the fixture file should hold. */
export function expectedFixtures() {
	const all = cases().map((entry) => {
		const max = entry.max ?? 500;
		const occurrences = expandToolEvents(
			entry.events.map(toEventRow),
			new Date(entry.start),
			new Date(entry.end),
			max,
		).map((occurrence) => ({ id: occurrence.id, startsAt: occurrence.startsAt, endsAt: occurrence.endsAt }));
		return { name: entry.name, events: entry.events, start: entry.start, end: entry.end, max, occurrences };
	});
	const note = "Generated by apps/macos/scripts/gen-calendar-fixtures.mjs from src/lib/calendar/tool-occurrences.ts.";
	return `${JSON.stringify({ note, cases: all }, null, "\t")}\n`;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
	const output = expectedFixtures();
	const name = relative(root, TARGET);
	if (process.argv.includes("--check")) {
		let current = "";
		try {
			current = readFileSync(TARGET, "utf8");
		} catch {
			// Missing counts as out of date.
		}
		if (current !== output) {
			console.error(`${name} is out of date with the web's repeat rules. Run: node apps/macos/scripts/gen-calendar-fixtures.mjs`);
			process.exit(1);
		}
		console.log(`${name} matches the web's repeat rules.`);
	} else {
		writeFileSync(TARGET, output);
		console.log(`Wrote ${name}.`);
	}
}
