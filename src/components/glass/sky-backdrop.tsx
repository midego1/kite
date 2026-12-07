"use client";

import { KiteGlyph } from "@/components/kite-glyph";
import { SkyChart } from "./sky-chart";
import { useSkyMotion } from "./use-sky-motion";

/**
 * The sky behind the glass: a dusk gradient, two soft fields, a weather chart and the kite on its line. Decoration
 * only, so it is hidden from assistive technology and takes no pointer events. It moves by CSS alone (`glass-sky-*`
 * in `glass.css`), on transforms of its own layers, and holds still when `useSkyMotion` says so.
 */
export function SkyBackdrop() {
	const { moves, paused } = useSkyMotion();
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
			<div className="glass-sky-drift">
				<SkyChart />
			</div>
			<div className="glass-sky-kite">
				<div className="glass-sky-mirror">
					<div className="glass-sky-sway">
						<svg className="glass-kite-line" viewBox="0 0 100 100" preserveAspectRatio="none" focusable="false">
							<path d="M8 9C34 44 70 78 100 100" vectorEffect="non-scaling-stroke" />
						</svg>
						<svg className="glass-kite-body" viewBox="-20 0 136 170" fill="none" focusable="false">
							<KiteGlyph fillId="glass-sky-fill" tailClassName="glass-kite-tail" />
						</svg>
					</div>
				</div>
			</div>
		</div>
	);
}
