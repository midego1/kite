import { readMarkSector, readMarkShare } from "./glass-row-utils";
import type { ReadCounts } from "./glass-row-utils";

/** A ring that fills with the unread part of a row. Decorative: its words travel in the row's link. */
export function GlassReadMark({ unread, total }: ReadCounts) {
	const eighths = readMarkShare(unread, total);
	return (
		<svg
			className="glass-read-mark"
			viewBox="0 0 16 16"
			width="14"
			height="14"
			aria-hidden="true"
			data-read-mark={eighths}
		>
			<circle cx="8" cy="8" r="6" className={eighths === 8 ? "glass-read-fill" : "glass-read-ring"} />
			{eighths > 0 && eighths < 8 && <path d={readMarkSector(eighths)} />}
		</svg>
	);
}
