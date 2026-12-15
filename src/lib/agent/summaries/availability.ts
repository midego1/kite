import { inArray } from "drizzle-orm";
import { createDb } from "@/db";
import { aiSummaries } from "@/db/schema/agent-summaries";
import { databaseKey, primaryDatabase } from "@/lib/d1-session-utils";
import { getAgentEnabled } from "../provider";

/** A change reaches other isolates within this time, as module state does; the isolate that saved it sees it at once. */
const CACHE_TTL_MS = 30_000;
const SHARED_CACHE_KEY = Symbol.for("kite.summaries.availability-cache");

type Timed<T> = { at: number; value: Promise<T> };
type Entry = { enabled?: Timed<boolean>; stored?: Timed<boolean | null> };

function entries(): { map: WeakMap<object, Entry> } {
	const holder = globalThis as { [SHARED_CACHE_KEY]?: { map: WeakMap<object, Entry> } };
	return (holder[SHARED_CACHE_KEY] ??= { map: new WeakMap() });
}

function entryFor(env: CloudflareEnv): Entry {
	const { map } = entries();
	const key = databaseKey(env.DB);
	let entry = map.get(key);
	if (!entry) map.set(key, (entry = {}));
	return entry;
}

/** The cached answer while fresh, else a new read shared by concurrent callers and forgotten again if it fails. */
function cached<T>(
	read: Timed<T> | undefined,
	load: () => Promise<T>,
	store: (timed: Timed<T> | undefined) => void,
): Promise<T> {
	if (read && Date.now() - read.at < CACHE_TTL_MS) return read.value;
	const timed = { at: Date.now(), value: load() };
	store(timed);
	timed.value.catch(() => store(undefined));
	return timed.value;
}

// Isolate caches fill from the primary: a lagging replica would otherwise serve an old value to the whole isolate.
const onPrimary = (env: CloudflareEnv): CloudflareEnv => ({ ...env, DB: primaryDatabase(env.DB) });

/**
 * Whether the assistant is on for the install, from a flag this isolate keeps for 30 seconds. With it off, the
 * summary state is the same for every message, so the reader's request answers before reading any.
 */
export function summariesSwitchedOn(env: CloudflareEnv): Promise<boolean> {
	const entry = entryFor(env);
	return cached(
		entry.enabled,
		() => getAgentEnabled(onPrimary(env)),
		(timed) => (entry.enabled = timed),
	);
}

/**
 * Whether any conversation or message summary is stored, or null while migration 0072 is pending. Only a configured
 * provider makes one, so with none set up and none stored there is no cached summary to look for.
 */
export function summariesStored(env: CloudflareEnv): Promise<boolean | null> {
	const entry = entryFor(env);
	return cached(
		entry.stored,
		async () => {
			try {
				const rows = await createDb(primaryDatabase(env.DB))
					.select({ id: aiSummaries.id })
					.from(aiSummaries)
					.where(inArray(aiSummaries.kind, ["thread", "message"]))
					.limit(1);
				return rows.length > 0;
			} catch {
				return null;
			}
		},
		(timed) => (entry.stored = timed),
	);
}

/** Forgets both flags in this isolate: the assistant switch was saved, or a restore rewrote the settings. */
export function clearSummaryAvailabilityCache(): void {
	entries().map = new WeakMap();
}
