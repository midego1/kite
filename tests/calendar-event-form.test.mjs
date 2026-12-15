import assert from "node:assert/strict";
import test from "node:test";
import { bundleModules } from "./support/modules-bundle.mjs";

// The viewer's time zone is the process's here, since there is no stored choice.
process.env.TZ = "UTC";

const calendar = "src/app/(calendar)/calendar";
const { newEventForm, eventForm, canSaveEventForm, editorSave, timeChangeSave, eventsByDay, createGestureStore } =
	await bundleModules("kite-calendar-form-", [
		["newEventForm, eventForm, canSaveEventForm, editorSave, timeChangeSave", `${calendar}/event-form-utils.ts`],
		["eventsByDay", `${calendar}/utils.ts`],
		["createGestureStore", `${calendar}/gesture-store.ts`],
	]);

const event = (overrides = {}) => ({
	id: "one",
	title: "Review",
	description: "Notes",
	location: "Room 2",
	attendees: JSON.stringify(["guest@example.com"]),
	color: "violet",
	startsAt: "2026-03-10T09:00:30.000Z",
	endsAt: "2026-03-10T10:00:00.000Z",
	repeat: "none",
	repeatDays: "[]",
	repeatAnchorDay: null,
	repeatUntil: null,
	excludedOccurrences: "[]",
	timeZone: "UTC",
	...overrides,
});
const sender = { id: "box", localPart: "owner", hostname: "example.com" };
const now = new Date("2026-03-01T00:00:00Z");

test("a new event lasts an hour, and an event opens with its own fields", () => {
	const fresh = newEventForm(new Date("2026-03-10T09:30:00Z"));
	assert.equal(fresh.startsAt, "2026-03-10T09:30");
	assert.equal(fresh.endsAt, "2026-03-10T10:30");
	const stored = eventForm(event());
	assert.equal(stored.color, "#7c3aed");
	assert.equal(stored.guests, "guest@example.com");
	assert.equal(stored.location, "Room 2");
});

test("saving needs a title, an end after the start and a day for a weekday series", () => {
	const form = { ...newEventForm(new Date("2026-03-10T09:00:00Z")), title: "Plan" };
	assert.equal(canSaveEventForm(form), true);
	assert.equal(canSaveEventForm({ ...form, title: "  " }), false);
	assert.equal(canSaveEventForm({ ...form, endsAt: form.startsAt }), false);
	assert.equal(canSaveEventForm({ ...form, repeat: "weekdays", repeatDays: [] }), false);
});

test("an untouched time keeps its stored seconds, and the request names the sending mailbox", () => {
	const stored = event();
	const { body } = editorSave(stored, { ...eventForm(stored), title: "Renamed" }, sender, now);
	assert.equal(body.title, "Renamed");
	assert.equal(body.startsAt, stored.startsAt);
	assert.equal(body.endsAt, stored.endsAt);
	assert.equal(body.mailboxId, "box");
	assert.equal(body.from, "owner@example.com");
	assert.equal(body.effectiveFrom, undefined);
	assert.equal(body.timeZone, "UTC");
	assert.deepEqual(body.attendees, ["guest@example.com"]);
});

test("times that end before they start are refused", () => {
	const form = { ...eventForm(event()), endsAt: "2026-03-10T08:00" };
	assert.deepEqual(editorSave(event(), form, sender, now), { error: "Enter valid event times." });
});

test("a repeating event changes from now on, except when one occurrence moves into the past", () => {
	const series = event({ repeat: "daily", startsAt: "2026-03-10T09:00:00.000Z" });
	const later = editorSave(series, { ...eventForm(series), startsAt: "2026-03-10T08:00" }, sender, now);
	assert.equal(later.body.effectiveFrom, now.toISOString());
	assert.equal(later.body.moveOccurrenceToPast, false);
	const past = editorSave(
		series,
		{ ...eventForm(series), startsAt: "2026-02-01T09:00", endsAt: "2026-02-01T10:00" },
		sender,
		now,
	);
	assert.equal(past.body.moveOccurrenceToPast, true);
	assert.equal(past.body.effectiveFrom, undefined);
	assert.equal(past.body.startsAt, "2026-02-01T09:00:00.000Z");
});

test("a drag or resize sends the stored fields with the new times, and no mailbox id", () => {
	const stored = event({ repeat: "monthly", repeatAnchorDay: 10 });
	const start = new Date("2026-03-10T11:00:00Z");
	const end = new Date("2026-03-10T12:00:00Z");
	const { body } = timeChangeSave(stored, start, end, { ...sender, senderAddresses: ["alias@example.com"] }, now);
	assert.equal(body.title, "Review");
	assert.equal(body.from, "alias@example.com");
	assert.equal("mailboxId" in body, false);
	assert.deepEqual(body.attendees, ["guest@example.com"]);
	// Moved within its day, a monthly series keeps the day it repeats on.
	assert.equal(body.repeatAnchorDay, 10);
	assert.equal(body.effectiveFrom, now.toISOString());
});

test("events are given to every day they touch, and an end at midnight does not touch the next", () => {
	const days = [10, 11, 12].map((day) => new Date(Date.UTC(2026, 2, day)));
	const overnight = event({ id: "night", startsAt: "2026-03-10T23:00:00Z", endsAt: "2026-03-11T01:00:00Z" });
	const toMidnight = event({ id: "late", startsAt: "2026-03-11T22:00:00Z", endsAt: "2026-03-12T00:00:00Z" });
	assert.deepEqual(
		eventsByDay([overnight, toMidnight], days).map((daily) => daily.map((item) => item.id)),
		[["night"], ["night", "late"], []],
	);
});

test("the gesture store tells its listeners of a change, and clearing an idle one says nothing", () => {
	const store = createGestureStore();
	let calls = 0;
	const stop = store.subscribe(() => calls++);
	store.clear();
	assert.equal(calls, 0);
	store.set({ dragged: event() });
	store.clear();
	assert.equal(calls, 2);
	assert.equal(store.get().dragged, null);
	stop();
	store.set({ dragged: event() });
	assert.equal(calls, 2);
});
