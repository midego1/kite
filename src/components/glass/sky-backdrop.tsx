"use client";

import { PixelSkyCanvas } from "./pixel-sky-canvas";
import { useSkyMotion } from "./use-sky-motion";

type SkyProps = {
	/** A page that never moves the sky: one frame, and no preference reads, listeners or idle timer. */
	still?: boolean;
	/** `page` for a centred column, such as the sign-in card, which the kite flies beside. */
	layout?: "sky" | "page";
	/** The app's rail as it is on screen, in CSS pixels. */
	railWidth?: number;
	/** Places the kite beside `page`'s centred content, or in a column at the end edge of `sky`; in CSS pixels. */
	column?: number;
};

/**
 * The sky behind the glass: a dusk gradient and two soft fields, with pixel clouds and the pixel kite on its line drawn
 * over them on a canvas (pixel-sky-utils.ts). Decoration only, so it is hidden from assistive technology and takes no
 * pointer events. Only the canvas moves, and it holds still when `useSkyMotion` says so.
 */
export function SkyBackdrop({ still = false, layout = "sky", railWidth, column }: SkyProps) {
	return still ? (
		<Sky layout={layout} column={column} moves={false} paused={false} />
	) : (
		<MovingSky layout={layout} railWidth={railWidth} column={column} />
	);
}

type DrawnSky = { layout: "sky" | "page"; railWidth?: number; column?: number };

function MovingSky(props: DrawnSky) {
	const { moves, paused } = useSkyMotion();
	return <Sky {...props} moves={moves} paused={paused} />;
}

function Sky({ layout, railWidth, column, moves, paused }: DrawnSky & { moves: boolean; paused: boolean }) {
	return (
		<div
			className="glass-sky"
			aria-hidden="true"
			data-motion={moves ? "on" : "off"}
			data-paused={moves && paused ? "" : undefined}
		>
			<div className="glass-sky-gradient" />
			<div className="glass-sky-warm" />
			<div className="glass-sky-deep" />
			{/* Painted left to right and flipped as a whole when the interface mirrors. */}
			<div className="glass-sky-mirror">
				<PixelSkyCanvas animate={moves && !paused} layout={layout} railWidth={railWidth} column={column} />
			</div>
		</div>
	);
}
