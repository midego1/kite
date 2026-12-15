import type { NavigationNeighbours, NavigationPosition } from "@/lib/messages/navigation-types";

/** The entries before (newer) and after (older) the open message in the reader's order. */
export type MessageNavigationResponse = NavigationNeighbours;

/** With `count=1`: the open entry's place in that order, and how many entries it has. */
export type MessageNavigationPositionResponse = NavigationPosition;
