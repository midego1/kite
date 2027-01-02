import { sha256Hex } from "@/lib/aws/sigv4";
import { readRestoreJob } from "@/lib/backups/restore-job-store";
import type { RestoreJob } from "@/lib/backups/restore-job-types";
import { databaseStateOf } from "@/lib/backups/restore-job-utils";
import { createLogger } from "@/lib/logger.mjs";

const log = createLogger("inbound");

/** How many notices that nothing proves can be held during one restore, and how many of them from one address. */
const HELD_PLACES = 1000;
const HELD_PLACES_PER_ADDRESS = 250;
/** Places looked at for one notice. Near the limit it may miss a free one; the provider then tries again. */
const TRIES = 8;

/** The most a store deletes in one request. */
const DELETE_AT_ONCE = 1000;

const PREFIX = "system/held-notices";

/** The restore whose places count now: putting the data back goes on with those of the restore it puts right. */
export function placesOf(job: RestoreJob | null | undefined): string {
	return job?.recoveryOf?.id ?? job?.id ?? "none";
}

/**
 * Takes one of the numbered places of restore `restoreId`, or answers null when none was found. A place is an object that
 * is only written when it is not there, so there are never more than `HELD_PLACES`, however many requests come at once,
 * on R2 as on disk. An address can only take the places of its own range, which begins where its hash says. Throws when
 * the storage does not answer: then nothing is held either.
 */
export async function takePlace(env: CloudflareEnv, restoreId: string, address: string): Promise<string | null> {
	const first = parseInt((await sha256Hex(address)).slice(0, 8), 16);
	const step = Math.floor(HELD_PLACES_PER_ADDRESS / TRIES);
	const begin = Math.floor(Math.random() * HELD_PLACES_PER_ADDRESS);
	for (let count = 0; count < TRIES; count++) {
		const place = (first + ((begin + count * step) % HELD_PLACES_PER_ADDRESS)) % HELD_PLACES;
		const key = `${PREFIX}/${restoreId}/${place}`;
		if (await env.BUCKET.put(key, "held", { onlyIf: { etagDoesNotMatch: "*" } })) return key;
	}
	return null;
}

/**
 * Gives the place back once the notice is done with. Never throws: one that stays only counts for its own restore, and
 * `sweepHeldPlaces` removes it.
 */
export async function leavePlace(env: CloudflareEnv, place: string | undefined): Promise<void> {
	if (!place) return;
	await env.BUCKET.delete(place).catch((error: unknown) => log.warn("inbound.place_not_left", { error }));
}

/**
 * Removes the places of restores that ended, every day. The list is read before the restore job, so those of a restore
 * that begins meanwhile are not in it; a notice that is still in the queue does not need its place any more.
 */
export async function sweepHeldPlaces(env: CloudflareEnv): Promise<number> {
	const left: string[] = [];
	for (let cursor: string | undefined, more = true; more;) {
		const page = await env.BUCKET.list({ prefix: `${PREFIX}/`, cursor });
		left.push(...page.objects.map(({ key }) => key));
		more = page.truncated;
		cursor = page.truncated ? page.cursor : undefined;
	}
	if (!left.length) return 0;
	const job = (await readRestoreJob(env.BUCKET))?.job ?? null;
	const current = databaseStateOf(job).state === "whole" ? null : `${PREFIX}/${placesOf(job)}/`;
	const ended = left.filter((key) => !current || !key.startsWith(current));
	for (let at = 0; at < ended.length; at += DELETE_AT_ONCE)
		await env.BUCKET.delete(ended.slice(at, at + DELETE_AT_ONCE));
	return ended.length;
}
