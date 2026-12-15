import type { SendHold } from "./use-send-holds-types";

/**
 * Runs a send that may take the composer slot, and gives the slot back however it ends. A send that ends normally has
 * already said how it went, and a hold answers only once; without this an unexpected error would keep every later
 * composer waiting until a reload.
 */
export async function releasingHold(
	take: () => SendHold,
	send: (takeHold: () => SendHold) => Promise<void>,
): Promise<void> {
	let hold: SendHold | null = null;
	try {
		await send(() => (hold = take()));
	} finally {
		// The assignment above happens in a callback, which the type narrowing does not follow.
		(hold as SendHold | null)?.done(false);
	}
}
