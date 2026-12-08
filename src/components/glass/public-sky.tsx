"use client";

import dynamic from "next/dynamic";

// The same sky as the glass inbox, in a chunk of its own: the page's gradient is already there without it. A public
// page holds it still, so it asks for no motion listeners either: behind its blurred sheets a moving sky would have
// them redrawn for as long as it is open. The inline `typeof window` check keeps the chunk out of the server build.
const Sky = dynamic(
	() =>
		(typeof window === "undefined" ? new Promise<never>(() => {}) : import("@/components/glass/sky-backdrop")).then(
			(module) => module.SkyBackdrop,
		),
	{ ssr: false },
);

/** `page` where the content is a centred column; the home page, a mailbox with a rail, keeps `sky`. */
export function PublicSky({ layout, column }: { layout?: "sky" | "page"; column?: number }) {
	return <Sky still layout={layout} column={column} />;
}
