import type { ReactNode } from "react";

/** Part of the assistant's area, for its own glass stylesheet. The wrapper has no box. */
export default function KiteActivityLayout({ children }: { children: ReactNode }) {
	return (
		<div data-area="assistant" className="contents">
			{children}
		</div>
	);
}
