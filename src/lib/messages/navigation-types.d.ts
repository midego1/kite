/** Unread entries come first in the reader's order, then read ones. */
export type NavigationGroup = "unread" | "read";

/** One keyset query: the first entry of a group below or above the open one (or anywhere), in the given order. */
export type NavigationCandidate = {
	group: NavigationGroup;
	bound: "below" | "above" | null;
	order: "asc" | "desc";
};

export type NavigationPlan = {
	next: NavigationCandidate[];
	previous: NavigationCandidate[];
};

export type NavigationNeighbours = {
	previousId: string | null;
	nextId: string | null;
	/** Whether the open entry was counted among the unread ones (false outside the folder). */
	openUnread: boolean;
};
