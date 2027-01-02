import type { SVGProps } from "react";

export type GlassIconName =
	| "inbox"
	| "star"
	| "clock"
	| "send"
	| "draft"
	| "archive"
	| "spam"
	| "trash"
	| "search"
	| "menu"
	| "list"
	| "lanes"
	| "reply"
	| "forward"
	| "clip"
	| "alert"
	| "close"
	| "back"
	| "next"
	| "up"
	| "down"
	| "refresh"
	| "pen"
	| "unread"
	| "keys"
	| "check";

export type GlassIconProps = Omit<SVGProps<SVGSVGElement>, "name"> & {
	name: GlassIconName;
	/** The box in rem. */
	size?: number;
};
