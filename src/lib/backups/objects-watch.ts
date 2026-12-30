import { AsyncLocalStorage } from "node:async_hooks";
import { createLogger } from "@/lib/logger.mjs";
import { withProgress, type FileProgress } from "@/lib/storage/progress";
import { OBJECTS_LEASE_MS } from "./objects-utils";

/**
 * On a self-hosted server nothing ends a delivery, so Kite looks itself whether a step of a copy or restore still gets
 * anywhere. Cloudflare ends one after 15 minutes: nothing here runs there.
 */

const log = createLogger("backups");

const LOOK_EVERY_MS = 30_000;
/** Looks without a sign of life after which a step is let go: just past its lease, so that the next one can take it. */
const QUIET_LOOKS = OBJECTS_LEASE_MS / LOOK_EVERY_MS + 1;
/**
 * How long a file that stands still is left to it, as long as a step could take before anybody looked: a storage may
 * still answer. After that it is ended, and the next try begins it again.
 */
const FILE_QUIET_MS = 30 * 60_000;
/**
 * How long one file may take while it moves. A step used to have 30 to 35 minutes for all its files, so nothing that
 * was copied before is lost, and 36 MiB fit in it at 10 KB a second. Slower than that is a trickle that would keep its
 * place in the queue for days.
 */
const FILE_MOVING_MS = 60 * 60_000;

/** A step this old begins no other file: the rest of its files get a message of their own, after what waits by then. */
const LONG_STEP_MS = 30 * 60_000;

/** Counted in looks, not by the time of day, which can be set. */
function every(look: () => void) {
	const timer = setInterval(look, LOOK_EVERY_MS);
	// Alone it is no reason for the process to stay.
	timer.unref?.();
	return timer;
}

/** One file that is being copied or put back. */
class FileWork implements FileProgress {
	private readonly stopper = new AbortController();
	private readonly listeners = new Set<() => void>();
	private readonly timer = every(() => this.look());
	private looks = 0;
	private quiet = 0;
	private finish!: () => void;
	readonly done = new Promise<void>((resolve) => (this.finish = resolve));
	readonly signal = this.stopper.signal;
	tooLong = false;

	readonly moved = () => {
		this.quiet = 0;
		for (const heard of this.listeners) heard();
	};

	constructor(heard: () => void) {
		this.listeners.add(heard);
	}

	private look() {
		this.quiet++;
		if (++this.looks * LOOK_EVERY_MS < FILE_MOVING_MS || this.signal.aborted) return;
		this.tooLong = true;
		this.stop();
	}

	/** Ends its reads and writes. What does not listen to that, as a disk that hangs, goes on. */
	stop() {
		this.stopper.abort(new Error("The file took too long"));
	}

	/** Waits until it is over. While it moves, whoever waits counts as moving too. */
	async wait(heard: () => void) {
		this.listeners.add(heard);
		if (this.quiet * LOOK_EVERY_MS >= FILE_QUIET_MS) this.stop();
		await this.done;
	}

	end() {
		clearInterval(this.timer);
		this.finish();
	}
}

/** What this process is writing now, by the key it writes, whichever step began it. */
const underWay = new Map<string, FileWork>();

/** The step was let go, so the next delivery has it. */
export class StepLetGoError extends Error {}

class StepWatch {
	private heard = true;
	private quiet = 0;
	private looks = 0;
	private held: { backupId: string; claim: string } | null = null;
	private readonly timer = every(() => void this.look());
	private letGo!: () => void;
	private isLetGo = false;
	/** True once nothing moved for longer than the lease. */
	readonly late = new Promise<boolean>((resolve) => (this.letGo = () => resolve(true)));

	constructor(private readonly env: CloudflareEnv) {}

	readonly moved = () => {
		this.heard = true;
	};

	hold(backupId: string, claim: string) {
		this.held = { backupId, claim };
		this.moved();
	}

	isLong() {
		return this.looks * LOOK_EVERY_MS >= LONG_STEP_MS;
	}

	assertHeld() {
		if (this.isLetGo) throw new StepLetGoError("The step was let go");
	}

	private async look() {
		this.looks++;
		if (!this.heard) {
			if (++this.quiet < QUIET_LOOKS) return;
			this.isLetGo = true;
			this.end();
			this.letGo();
			return;
		}
		this.heard = false;
		this.quiet = 0;
		if (!this.held) return;
		const { backupId, claim } = this.held;
		// The lease counts from here (`heldUntil`). The cursor stays as it is: the step saves over the one it read.
		await this.env.DB.prepare(
			"UPDATE backups SET objects_updated_at = ? WHERE id = ? AND objects_status IN ('copying', 'restoring') AND json_extract(objects_cursor, '$.claim') = ?",
		)
			.bind(Math.floor(Date.now() / 1000), backupId, claim)
			.run()
			.catch((error: unknown) => log.warn("backup.objects_lease_not_renewed", { backupId, error }));
	}

	end() {
		clearInterval(this.timer);
	}
}

const steps = new AsyncLocalStorage<StepWatch>();

/** This delivery holds the step now. */
export const holdStep = (backupId: string, claim: string) => steps.getStore()?.hold(backupId, claim);

/** The step got somewhere without moving a file, as with a part of the list. */
export const signOfLife = () => steps.getStore()?.moved();

/** Whether the step may begin a file after `handled` others, or leaves it to the next one. Cloudflare sets its own end. */
export const mayBegin = (handled: number) => !handled || !steps.getStore()?.isLong();

/**
 * Runs a step for as long as it gets anywhere. True when it was let go because it did not: it may still go on, but
 * begins no other file.
 */
export async function runWatched(env: CloudflareEnv, run: () => Promise<unknown>, late: (error: unknown) => void) {
	const step = new StepWatch(env);
	const work = steps.run(step, run);
	try {
		if (!(await Promise.race([work.then(() => false), step.late]))) return false;
		work.catch(late);
		return true;
	} finally {
		step.end();
	}
}

/**
 * Does the file that is written to `target`, after any other step of this process that is still at it: two of them would
 * share the line, and neither might get there. True when it had to be ended because it took too long.
 */
export async function oneAtATime(target: string, doIt: () => Promise<void>): Promise<boolean> {
	const step = steps.getStore();
	if (!step) {
		await doIt();
		return false;
	}
	step.assertHeld();
	for (let other = underWay.get(target); other; other = underWay.get(target)) {
		await other.wait(step.moved);
		step.assertHeld();
	}
	const work = new FileWork(step.moved);
	underWay.set(target, work);
	try {
		await withProgress(work, doIt);
	} finally {
		underWay.delete(target);
		work.end();
	}
	step.moved();
	return work.tooLong;
}

/** For a file that is given up: what still works on it is ended. */
export const stopFile = (target: string) => underWay.get(target)?.stop();
