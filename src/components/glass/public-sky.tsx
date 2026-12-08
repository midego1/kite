"use client";

import dynamic from "next/dynamic";

// The same sky as the glass inbox, in a chunk of its own: the page's gradient is already there without it. A public
// page holds it still, so it asks for no motion listeners either. The inline `typeof window` check keeps the chunk
// out of the server build.
const Sky = dynamic(
	() =>
		(typeof window === "undefined" ? new Promise<never>(() => {}) : import("@/components/glass/sky-backdrop")).then(
			(module) => module.SkyBackdrop,
		),
	{ ssr: false },
);

export function PublicSky() {
	return <Sky still />;
}
