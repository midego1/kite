import { AsyncLocalStorage } from "node:async_hooks";

/** Hears of every chunk that the reads and writes of one file move, and ends them when `signal` says so. */
export type FileProgress = { moved: () => void; readonly signal: AbortSignal };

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
