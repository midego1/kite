"use client";

import { useGlassInbox } from "@/components/glass/use-glass-inbox";
import { usePaletteSource } from "@/components/shortcuts/palette-registry";
import type { SelectionPaletteSource } from "@/components/shortcuts/palette-context-types";

/** Offers the selection toolbar's actions to the command palette, as the toolbar has them. */
export function useSelectionPaletteSource(selection: Omit<SelectionPaletteSource, "glass">) {
	const glass = useGlassInbox();
	const signature = [
		glass,
		selection.count,
		selection.phishing,
		...selection.actions.map((item) => `${item.id}:${item.label}:${item.disabled}`),
		...selection.moveTargets.map((item) => item.label),
		...selection.folders.map((item) => item.name),
	].join("|");
	usePaletteSource("selection", { ...selection, glass }, signature);
}
