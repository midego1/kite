"use client";

import dynamic from "next/dynamic";

// The pixel sky in a chunk of its own, like the page's sky (public-sky.tsx); the window's gradient is there without it.
const PixelSkyWindow = dynamic(
	() =>
		(typeof window === "undefined" ? new Promise<never>(() => {}) : import("@/components/glass/pixel-sky-window")).then(
			(module) => module.PixelSkyWindow,
		),
	{ ssr: false },
);

/**
 * The Welcome email's picture: the pixel kite over drifting pixel clouds. A banner above the text on a narrow reader, a
 * column beside it on a wide one. Decorative, so hidden from assistive technology.
 */
export function HomeKiteScene({ className = "" }: { className?: string }) {
	return (
		<div aria-hidden="true" className={`home-kite-scene pointer-events-none ${className}`}>
			<PixelSkyWindow />
		</div>
	);
}
