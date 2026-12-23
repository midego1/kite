import type { PageRange } from "./types";

export type MessageListPagerState = {
	range: PageRange;
	/** More than one page, also while another one is on its way (the arrows are off then). */
	several: boolean;
	canPrevious: boolean;
	canNext: boolean;
	previous: () => void;
	next: () => void;
};
