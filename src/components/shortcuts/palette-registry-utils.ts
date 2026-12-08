import type { PaletteSources } from "./palette-context-types";

type Kind = keyof PaletteSources;
type Reader<K extends Kind> = () => PaletteSources[K] | null;

/**
 * Where mounted views leave what the palette may do with them. A view registers a reader, not a snapshot, so a
 * command always runs the view's latest handler; `changed` says the offer itself changed while the palette is open.
 */
export function createPaletteRegistry() {
	const readers: { [K in Kind]?: Set<Reader<K>> } = {};
	const listeners = new Set<() => void>();
	let version = 0;
	const changed = () => {
		version += 1;
		for (const listener of listeners) listener();
	};
	return {
		add<K extends Kind>(kind: K, read: Reader<K>): () => void {
			const set = (readers[kind] ??= new Set() as never) as Set<Reader<K>>;
			set.add(read);
			changed();
			return () => {
				set.delete(read);
				changed();
			};
		},
		changed,
		/** Every source of a kind, the one mounted last first. */
		all<K extends Kind>(kind: K): PaletteSources[K][] {
			const set = (readers[kind] ?? new Set()) as Set<Reader<K>>;
			return [...set].reverse().flatMap((read) => read() ?? []);
		},
		subscribe(listener: () => void): () => void {
			listeners.add(listener);
			return () => listeners.delete(listener);
		},
		version: () => version,
	};
}

export type PaletteRegistry = ReturnType<typeof createPaletteRegistry>;
