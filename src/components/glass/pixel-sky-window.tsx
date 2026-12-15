"use client";

import { PixelSkyCanvas } from "./pixel-sky-canvas";
import { useSkyMotion } from "./use-sky-motion";

/**
 * A window onto the pixel sky inside a page: the kite in the middle, clouds drifting past. Its parent gives it a size
 * and a sky gradient, so nothing moves when it arrives, and it holds still when the sky would (`useSkyMotion`).
 */
export function PixelSkyWindow() {
	const { moves, paused } = useSkyMotion();
	return (
		<div className="glass-sky-mirror" data-motion={moves ? "on" : "off"}>
			<PixelSkyCanvas animate={moves && !paused} layout="scene" />
		</div>
	);
}
