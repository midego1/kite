import { AsyncLocalStorage } from "node:async_hooks";

/** Hears of every chunk that the reads and writes of one file move, and ends them when `signal` says so. */
export type FileProgress = {
	moved: () => void;
	readonly signal: AbortSignal;
	/** A large body that is in memory goes out piece by piece, so that it can be seen to move (`piecesOf`). */
	readonly inPieces?: boolean;
};

const watched = new AsyncLocalStorage<FileProgress>();

export const withProgress = <T>(progress: FileProgress, run: () => Promise<T>): Promise<T> =>
	watched.run(progress, run);

export const currentProgress = (): FileProgress | undefined => watched.getStore();

/** For what has to be cleaned up after a file, also when it was ended. */
export const withoutProgress = <T>(run: () => Promise<T>): Promise<T> => watched.exit(run);

/** The same stream; for a file that somebody watches, it counts as moving with each chunk and can be ended. */
export function watchBody(body: ReadableStream<Uint8Array>): ReadableStream<Uint8Array> {
	const progress = currentProgress();
	if (!progress) return body;
	const { moved, signal } = progress;
	const passing = new TransformStream<Uint8Array, Uint8Array>({
		start(controller) {
			const end = () => controller.error(signal.reason);
			if (signal.aborted) end();
			// An error reaches both sides at once, also while neither moves; a pipe that is cancelled waits for them.
			else signal.addEventListener("abort", end, { once: true });
		},
		transform(chunk, controller) {
			moved();
			controller.enqueue(chunk);
		},
	});
	return body.pipeThrough(passing);
}

const PIECE_BYTES = 64 * 1024;
/** A smaller body goes out in one piece: it is over before anybody would wonder. */
const PIECES_FROM_BYTES = 1_000_000;

/** `bytes` as a stream whose every piece counts as moving, or null when nobody asked for that. */
export function piecesOf(bytes: Uint8Array): ReadableStream<Uint8Array> | null {
	if (!currentProgress()?.inPieces || bytes.byteLength < PIECES_FROM_BYTES) return null;
	let from = 0;
	const pieces = new ReadableStream<Uint8Array>(
		{
			pull(controller) {
				if (from >= bytes.byteLength) return controller.close();
				controller.enqueue(bytes.subarray(from, from + PIECE_BYTES));
				from += PIECE_BYTES;
			},
		},
		{ highWaterMark: 0 },
	);
	return watchBody(pieces);
}
