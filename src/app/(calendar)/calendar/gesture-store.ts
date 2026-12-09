import type { GestureState, GestureStore } from "./gesture-types";

const IDLE: GestureState = { dragged: null, resizing: null, preview: null };

/**
 * What is being dragged or resized, outside React state: a pointer move then redraws only the preview in its column,
 * not the page and its grid.
 */
export function createGestureStore(): GestureStore {
	let state = IDLE;
	const listeners = new Set<() => void>();
	return {
		get: () => state,
		subscribe: (listener) => {
			listeners.add(listener);
			return () => listeners.delete(listener);
		},
		set: (change) => {
			state = { ...state, ...change };
			for (const listener of listeners) listener();
		},
		clear: () => {
			if (state === IDLE) return;
			state = IDLE;
			for (const listener of listeners) listener();
		},
	};
}

/** The event being moved or resized, which the grid dims. */
export function activeEventId(state: GestureState): string | null {
	return state.dragged?.id ?? state.resizing?.id ?? null;
}
