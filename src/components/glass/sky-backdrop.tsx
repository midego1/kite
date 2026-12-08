"use client";

import { SkyChart } from "./sky-chart";
import { useSkyMotion } from "./use-sky-motion";

/**
 * The sky behind the glass: a dusk gradient, two soft fields, a weather chart and the kite on its line. Decoration
 * only, so it is hidden from assistive technology and takes no pointer events. It moves by CSS alone (`glass-sky-*`
 * in `glass.css`), on transforms of its own layers, and holds still when `useSkyMotion` says so.
 * A page that never moves it passes `still`, which skips the preference reads, the listeners and the idle timer.
 */
export function SkyBackdrop({ still = false }: { still?: boolean }) {
	return still ? <Sky moves={false} paused={false} /> : <MovingSky />;
}

function MovingSky() {
	const { moves, paused } = useSkyMotion();
	return <Sky moves={moves} paused={paused} />;
}

function Sky({ moves, paused }: { moves: boolean; paused: boolean }) {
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
						<svg className="glass-kite-body" viewBox="0 0 130 240" fill="none" focusable="false">
							<path className="glass-kite-tail" d="M39 118c-12 20 14 30 4 52s-20 30-6 54" />
							<path className="glass-kite-tail" d="M31 146l14 5M41 178l-13 7M33 206l13 4" />
							{/* A paler kite than the logo's, so it reads as light through glass. */}
							<g transform="translate(4 4) scale(1.25)">
								<path
									d="M62 5 L85 50 L28 91 L11 25 Z"
									fill="#ffffff"
									fillOpacity="0.94"
									stroke="#ffffff"
									strokeWidth="3"
									strokeLinejoin="round"
								/>
								<path d="M62 5 L11 25 L49 37.9 Z" fill="#7fa2ff" fillOpacity="0.38" />
								<path d="M85 50 L28 91 L49 37.9 Z" fill="#9b7bf7" fillOpacity="0.5" />
								<path
									d="M11 25 L85 50 M62 5 L28 91"
									stroke="#343a9a"
									strokeOpacity="0.75"
									strokeWidth="2.4"
									strokeLinecap="round"
								/>
							</g>
						</svg>
					</div>
				</div>
			</div>
		</div>
	);
}
