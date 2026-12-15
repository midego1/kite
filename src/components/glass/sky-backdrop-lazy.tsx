"use client";

import dynamic from "next/dynamic";

// The inline `typeof window` check keeps the chunk out of the server build; the classic design never loads it.
export const LazySkyBackdrop = dynamic(
	() =>
		(typeof window === "undefined" ? new Promise<never>(() => {}) : import("./sky-backdrop")).then(
			(module) => module.SkyBackdrop,
		),
	{ ssr: false },
);
