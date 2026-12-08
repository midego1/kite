"use client";

import dynamic from "next/dynamic";

// The same sky as the glass inbox, in a chunk of its own: the page's gradient is already there without it. The page
// passes `still`: behind its blurred sheets a moving sky would have them redrawn for as long as it is open. The inline
// `typeof window` check keeps the chunk out of the server build.
export const HomeSky = dynamic(
	() =>
		(typeof window === "undefined" ? new Promise<never>(() => {}) : import("@/components/glass/sky-backdrop")).then(
			(module) => module.SkyBackdrop,
		),
	{ ssr: false },
);
