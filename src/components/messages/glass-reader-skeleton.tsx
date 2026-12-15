import { GlassBone } from "@/components/glass/kit/glass-bone";

/**
 * The glass reader while a message loads. The toolbar's line holds its place, and the bones fade in only after a
 * moment, so a message that arrives quickly is the first thing the frosted pane shows.
 */
export function GlassReaderSkeleton() {
	return (
		<div className="glass-reader-loading" aria-hidden="true">
			<div className="glass-reader-loading-bar" />
			<div className="glass-reader-loading-body">
				<GlassBone className="glass-reader-loading-title w-3/5" />
				<GlassBone className="w-2/5" />
				<GlassBone className="mt-4 w-full" />
				<GlassBone className="w-11/12" />
				<GlassBone className="w-4/5" />
			</div>
		</div>
	);
}
