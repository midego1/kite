import { useQuery } from "@tanstack/react-query";
import { Cloud, Plus, RefreshCw, Search } from "lucide-react";
import { useId, useState } from "react";
import { SectionRowSkeleton } from "@/components/page-skeletons";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { List, ListRow } from "@/components/ui/list";
import { EmptyState, FormError, PageSection } from "@/components/ui/page";
import type { AvailableZonesResponse, CloudflareZoneView } from "@/lib/domains/available-types";
import { cn } from "@/lib/utils";
import { ApiError, requestJson } from "./api";
import { searchZones, ZONE_ROWS_STEP, ZONE_SEARCH_FROM, zoneNote, zonesNotAdded } from "./cloudflare-zones-utils";

export const CLOUDFLARE_ZONES_QUERY_KEY = ["cloudflare-zones"];

type AddZone = (hostname: string, from: HTMLElement) => void;

function ZoneRow({ zone, onAdd, adding }: { zone: CloudflareZoneView; onAdd: AddZone; adding: boolean }) {
	const noteId = useId();
	const note = zoneNote(zone);
	const addable = zone.state === "available";
	return (
		<ListRow asChild className="max-md:px-0">
			<li>
				<div className="min-w-0 flex-1">
					<span
						className={cn(
							"block text-sm font-medium [overflow-wrap:anywhere]",
							addable ? "text-neutral-900" : "text-neutral-500",
						)}
					>
						{zone.name}
					</span>
					{note && (
						<span id={noteId} className="mt-0.5 block text-xs text-neutral-500 [overflow-wrap:anywhere]">
							{note}
						</span>
					)}
				</div>
				<Button
					size="sm"
					variant="outline"
					className="shrink-0 pointer-coarse:h-11"
					disabled={!addable || adding}
					aria-label={`Add ${zone.name}`}
					aria-describedby={note ? noteId : undefined}
					onClick={(event) => onAdd(zone.name, event.currentTarget)}
				>
					<Plus className="h-3.5 w-3.5" aria-hidden="true" />
					Add
				</Button>
			</li>
		</ListRow>
	);
}

function ZoneList({ zones, onAdd, adding }: { zones: CloudflareZoneView[]; onAdd: AddZone; adding: boolean }) {
	const [query, setQuery] = useState("");
	const [limit, setLimit] = useState(ZONE_ROWS_STEP);
	const searchable = zones.length > ZONE_SEARCH_FROM;
	const found = searchable ? searchZones(zones, query) : zones;
	const hidden = found.length - limit;
	return (
		<>
			{searchable && (
				<div className="relative">
					<Search
						aria-hidden="true"
						className="pointer-events-none absolute start-3 top-1/2 h-4 w-4 -translate-y-1/2 text-neutral-500"
					/>
					<Input
						type="search"
						value={query}
						onChange={(event) => {
							setQuery(event.target.value);
							setLimit(ZONE_ROWS_STEP);
						}}
						aria-label="Search domains in Cloudflare"
						placeholder="Search domains in Cloudflare"
						className="ps-9"
					/>
				</div>
			)}
			{found.length === 0 ? (
				<p role="status" className="py-4 text-sm text-neutral-500">
					No domain matches “{query.trim()}”.
				</p>
			) : (
				<List asChild className="admin-domains">
					<ul aria-label="Domains in Cloudflare, not added yet">
						{found.slice(0, limit).map((zone) => (
							<ZoneRow key={zone.id} zone={zone} onAdd={onAdd} adding={adding} />
						))}
					</ul>
				</List>
			)}
			{hidden > 0 && (
				<Button variant="outline" size="sm" onClick={() => setLimit(limit + ZONE_ROWS_STEP)}>
					Show {Math.min(hidden, ZONE_ROWS_STEP)} more
				</Button>
			)}
		</>
	);
}

/**
 * The domains on the Cloudflare account that Kite does not use yet. It loads by itself, so a slow or failing
 * Cloudflare never holds up the connected domains above it, and a failed refresh keeps the list that was there.
 */
export function CloudflareZonesSection({ onAdd, adding }: { onAdd: AddZone; adding: boolean }) {
	const query = useQuery({
		queryKey: CLOUDFLARE_ZONES_QUERY_KEY,
		queryFn: () => requestJson<AvailableZonesResponse>("/api/domains/available", "GET"),
		// A lookup that failed is not repeated by itself: Cloudflare has just said no, or is slow.
		retry: false,
		refetchOnMount: true,
	});
	const list = query.data?.available ? query.data : null;
	if (query.data && !list && !query.isError) return null;
	const zones = list ? zonesNotAdded(list.zones) : null;

	return (
		<PageSection
			title={
				<span className="flex flex-wrap items-center gap-2">
					In Cloudflare, not added yet
					{zones && <Badge variant="secondary">{zones.length}</Badge>}
				</span>
			}
			description="Only domains the Cloudflare API token can read are listed. To add a subdomain, use New domain and type its name."
			actions={
				<Button
					variant="outline"
					size="sm"
					className="pointer-coarse:h-11"
					aria-busy={query.isFetching}
					onClick={() => {
						if (!query.isFetching) void query.refetch();
					}}
				>
					<RefreshCw aria-hidden="true" className={cn("h-3.5 w-3.5", query.isFetching && "animate-spin")} />
					Refresh
				</Button>
			}
		>
			{query.isPending && (
				<div role="status" aria-label="Loading domains from Cloudflare">
					<SectionRowSkeleton />
				</div>
			)}
			{query.isError && !query.isFetching && (
				<FormError>
					{query.error instanceof ApiError ? query.error.message : "The domains in Cloudflare could not be loaded."}
				</FormError>
			)}
			{zones?.length === 0 && (
				<EmptyState
					icon={Cloud}
					title="No other domains found"
					description="Every domain the API token can read is already in Kite. If one is missing, check that the token has Zone: Read for it."
				/>
			)}
			{zones && zones.length > 0 && <ZoneList zones={zones} onAdd={onAdd} adding={adding} />}
			{list?.truncated && (
				<p className="text-sm text-neutral-500">
					Only the first {list.zones.length} domains are shown. Add another one by typing its name in New domain.
				</p>
			)}
		</PageSection>
	);
}
