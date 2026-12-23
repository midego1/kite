import clsx from "clsx";
import type { GlassIconName, GlassIconProps } from "./glass-icon-types";

// The design's own line icons (docs/kite-inbox/index.html), on a 24 grid. Drawn at stroke 1.6, thinner than lucide's 2.
const PATHS: Record<GlassIconName, string> = {
	inbox: "M4 13l2.5-7.5h11L20 13v5.5H4z M4 13h4.5l1 2.5h5l1-2.5H20",
	star: "M12 3.8l2.5 5.2 5.7.8-4.1 4 1 5.7-5.1-2.7-5.1 2.7 1-5.7-4.1-4 5.7-.8z",
	clock: "M4 12a8 8 0 1 0 16 0a8 8 0 1 0-16 0 M12 7.5V12l3 2",
	send: "M4 11.5L20 5l-6 15-2.6-6.2z M11.4 13.8L20 5",
	draft: "M6.5 3.5h7.5l3.5 3.5v13.5h-11z M14 3.5V7h3.5 M9.5 12h5M9.5 15.5h5",
	archive: "M4 5h16v4H4z M5.5 9v10h13V9 M10 13h4",
	spam: "M8.5 3.5h7l5 5v7l-5 5h-7l-5-5v-7z M12 8v5M12 16v.4",
	trash: "M5 7h14 M9.5 7V4.5h5V7 M7 7l1 13h8l1-13",
	search: "M4.5 11a6.5 6.5 0 1 0 13 0a6.5 6.5 0 1 0-13 0 M16 16l4.5 4.5",
	menu: "M4 7h16M4 12h16M4 17h16",
	list: "M6.5 4.5h11A2.5 2.5 0 0 1 20 7v10a2.5 2.5 0 0 1-2.5 2.5h-11A2.5 2.5 0 0 1 4 17V7a2.5 2.5 0 0 1 2.5-2.5z M8 9.5h8M8 14.5h8",
	lanes:
		"M5.1 4.5h1.4a1.6 1.6 0 0 1 1.6 1.6v11.8a1.6 1.6 0 0 1-1.6 1.6H5.1a1.6 1.6 0 0 1-1.6-1.6V6.1a1.6 1.6 0 0 1 1.6-1.6z M11.3 4.5h1.4a1.6 1.6 0 0 1 1.6 1.6v11.8a1.6 1.6 0 0 1-1.6 1.6h-1.4a1.6 1.6 0 0 1-1.6-1.6V6.1a1.6 1.6 0 0 1 1.6-1.6z M17.5 4.5h1.4a1.6 1.6 0 0 1 1.6 1.6v11.8a1.6 1.6 0 0 1-1.6 1.6h-1.4a1.6 1.6 0 0 1-1.6-1.6V6.1a1.6 1.6 0 0 1 1.6-1.6z",
	reply: "M10 6l-6 6 6 6 M4 12h9a7 7 0 0 1 7 7",
	forward: "M14 6l6 6-6 6 M20 12h-9a7 7 0 0 0-7 7",
	clip: "M19 11.5l-7.2 7.2a4.5 4.5 0 0 1-6.4-6.4l8-8a3 3 0 0 1 4.3 4.3l-7.7 7.7a1.5 1.5 0 0 1-2.2-2.2l6.9-6.9",
	alert: "M12 4l9 16H3z M12 10v5M12 17.5v.4",
	close: "M6 6l12 12M18 6L6 18",
	back: "M14.5 5.5L8 12l6.5 6.5",
	next: "M9.5 5.5L16 12l-6.5 6.5",
	up: "M5.5 14.5L12 8l6.5 6.5",
	down: "M5.5 9.5L12 16l6.5-6.5",
	refresh: "M19.5 12a7.5 7.5 0 1 1-2.2-5.3 M19.5 4.5V9H15",
	pen: "M4 20l1-4.5L16.5 4a2.1 2.1 0 0 1 3 3L8 18.5z M14.5 6l3 3",
	unread: "M4 6.5h16v11H4z M4 7l8 6 8-6",
	keys: "M3 7h18v10H3z M7 11h.2M11 11h.2M15 11h.2M8 14h8",
	check: "M5 12.5l4.5 4.5L19 7.5",
};

/** Arrows that point along the line of text turn round when the interface mirrors. */
const DIRECTIONAL: ReadonlySet<GlassIconName> = new Set(["reply", "forward", "back", "next"]);

/**
 * One line icon of the glass design. Decorative: the control around it carries the name. `size` is the box in rem
 * (1.125 in toolbars and the rail, 1 in rows and switches).
 */
export function GlassIcon({ name, size = 1.125, className, ...props }: GlassIconProps) {
	return (
		<svg
			{...props}
			viewBox="0 0 24 24"
			aria-hidden="true"
			focusable="false"
			data-glass-icon={name}
			className={clsx("glass-icon", DIRECTIONAL.has(name) && "rtl:-scale-x-100", className)}
			style={{ width: `${size}rem`, height: `${size}rem` }}
		>
			<path d={PATHS[name]} />
		</svg>
	);
}
