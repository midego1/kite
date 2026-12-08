"use client";

import { createContext, useContext, useEffect, useRef } from "react";
import type { PaletteSources } from "./palette-context-types";
import type { PaletteRegistry } from "./palette-registry-utils";

/** Provided by `ShortcutsProvider`; a view drawn without one simply offers the palette nothing. */
export const PaletteRegistryContext = createContext<PaletteRegistry | null>(null);

/**
 * Offers the calling view's actions to the command palette while it is mounted. Nothing is built or loaded until
 * the palette opens. `signature` names everything that changes which commands appear, so an open palette follows.
 */
export function usePaletteSource<K extends keyof PaletteSources>(
	kind: K,
	value: PaletteSources[K] | null,
	signature: string,
) {
	const registry = useContext(PaletteRegistryContext);
	const latest = useRef(value);
	useEffect(() => {
		latest.current = value;
	});
	useEffect(() => registry?.add(kind, () => latest.current), [registry, kind]);
	useEffect(() => registry?.changed(), [registry, signature]);
}
