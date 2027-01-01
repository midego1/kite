import { StorageOutOfReachError } from "./out-of-reach";
import { withProgress } from "./progress";

/** A store that hangs instead of failing: it gets this long, and more for the size of the file. */
const ANSWER_LIMIT_MS = 10_000;
/** A store slower than 100 KB a second is of no use, unless the file can be seen to move. */
const SLOWEST_BYTES_PER_MS = 100;
/** What is said to have moved may still be on its way: the sockets in between hold no more than this. */
const UNDER_WAY_BYTES = 5_000_000;

/**
 * Runs one write of `size` bytes and ends it when the store does nothing with it. A store Kite sends the file to itself
 * (S3) shows each piece that goes (`currentProgress`), so a slow line has all the time it needs while the file moves. A
 * binding or a disk shows nothing, and gets time by the size of the file. A write that was ended may still arrive:
 * `ended` is told about it with the write itself.
 */
export async function putWhileMoving<T>(
	size: number,
	put: () => Promise<T>,
	ended: (write: Promise<T>) => Promise<void>,
): Promise<T> {
	const stopper = new AbortController();
	let timer: ReturnType<typeof setTimeout> | undefined;
	let write: Promise<T> | undefined;
	const late = new Promise<"late">((resolve) => {
		const wait = (bytes: number) => {
			clearTimeout(timer);
			timer = setTimeout(() => resolve("late"), ANSWER_LIMIT_MS + bytes / SLOWEST_BYTES_PER_MS);
		};
		wait(size);
		const moved = () => wait(Math.min(size, UNDER_WAY_BYTES));
		write = withProgress({ moved, signal: stopper.signal, inPieces: true }, put);
	});
	try {
		const first = await Promise.race([write!.then((value) => ({ value })), late]);
		if (first !== "late") return first.value;
	} finally {
		clearTimeout(timer);
	}
	const cause = new DOMException("The file storage did not take the file in time", "TimeoutError");
	stopper.abort(cause);
	await ended(write!);
	throw new StorageOutOfReachError({ cause });
}
