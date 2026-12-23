"use client";

import { GlassBone } from "@/components/glass/kit/glass-bone";
import { GlassButton } from "@/components/glass/kit/glass-button";
import { GlassEmptyState } from "@/components/glass/kit/glass-empty-state";
import { useMailSearch } from "@/components/mail-search/mail-search-context";
import { useT } from "@/lib/i18n/use-t";
import type { MessageFolder } from "@/hooks/types";
import { emptyCopy, NO_MAILBOX } from "./glass-list-states-utils";
import { withoutChipTerms } from "./message-list-chips-utils";

const SKELETON_ROWS = 12;

/** Twelve placeholder rows, as high as the rows to come. Decorative: the list itself says it is busy. */
export function GlassListSkeleton() {
	return (
		<div aria-hidden="true" data-glass-skeleton="">
			{Array.from({ length: SKELETON_ROWS }, (_, index) => (
				<div key={index} className="glass-skeleton-row">
					<GlassBone className="glass-bone-dot" />
					<GlassBone style={{ width: `${25 + ((index * 37) % 25)}%` }} />
					<GlassBone className="w-8" />
					<GlassBone style={{ width: `${55 + ((index * 53) % 40)}%` }} />
				</div>
			))}
		</div>
	);
}

export function GlassListEmpty({
	folder,
	customFolder,
	filtered,
	unavailable = false,
}: {
	folder: MessageFolder;
	customFolder: boolean;
	filtered: boolean;
	unavailable?: boolean;
}) {
	const t = useT();
	const { query, setQuery } = useMailSearch();
	const searched = unavailable ? "" : withoutChipTerms(query).trim();
	const copy = unavailable ? NO_MAILBOX : emptyCopy(folder, customFolder, filtered);
	return (
		<GlassEmptyState
			title={searched ? t("No mail matches “{query}”", { query: searched }) : t(copy.title)}
			actions={searched ? <GlassButton onClick={() => setQuery("")}>{t("Clear search")}</GlassButton> : undefined}
		>
			{t(copy.text)}
		</GlassEmptyState>
	);
}
