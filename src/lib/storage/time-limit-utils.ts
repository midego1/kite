/**
 * Runs a question to a store that may never answer. After `ms` it throws a `TimeoutError`, which counts as a store that
 * is out of reach (`isStoreUnreachable`). The request itself is let go of, not stopped: a binding cannot be.
 */
export async function withinTime<T>(ms: number, run: () => Promise<T>): Promise<T> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	const late = new Promise<never>((_resolve, reject) => {
		timer = setTimeout(() => reject(new DOMException("The file storage did not answer in time", "TimeoutError")), ms);
	});
	try {
		return await Promise.race([run(), late]);
	} finally {
		clearTimeout(timer);
	}
}
