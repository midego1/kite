export function BookingListSkeleton() {
	return (
		<div role="status" aria-label="Loading meetings" className="divide-y divide-glass-hair border-y border-glass-hair">
			<span className="sr-only">Loading meetings…</span>
			{[0, 1, 2].map((item) => (
				<div key={item} className="px-2 py-5 motion-safe:animate-pulse">
					<div className="h-5 w-2/3 rounded bg-glass-hair" />
					<div className="mt-4 h-3 w-5/6 rounded bg-glass-hair" />
					<div className="mt-3 h-3 w-1/3 rounded bg-glass-hair" />
				</div>
			))}
		</div>
	);
}
