import type { SQL } from "drizzle-orm";
import type { AppDatabase } from "@/db";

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

/** Where the open entry stands in the reader's order: 1 is the first of the unread ones, or of all with none. */
export type NavigationPosition = {
	/** Null when the open message is not in the folder. */
	position: number | null;
	/** How many entries the folder has; null with `position`. */
	total: number | null;
	openUnread: boolean;
};

export type NavigationRequest = {
	db: AppDatabase;
	/** The folder's rows, whatever the mailbox (the folder, an account view). */
	rows: SQL;
	/** The mailboxes in scope (`resolveMailboxScope`). */
	mailboxIds: readonly string[];
	userId: string;
	messageId: string;
	opened: readonly string[];
	grouped: boolean;
	/** For the position: count the open entry among the unread ones, as the neighbours on screen did. */
	countOpenUnread?: boolean;
};
