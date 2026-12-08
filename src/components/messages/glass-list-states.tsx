"use client";

import { GlassBone } from "@/components/glass/kit/glass-bone";
import { GlassButton } from "@/components/glass/kit/glass-button";
import { GlassEmptyState } from "@/components/glass/kit/glass-empty-state";
import { useMailSearch } from "@/components/mail-search/mail-search-context";
import { useT } from "@/lib/i18n/use-t";
import type { MessageFolder } from "@/hooks/types";
import { emptyCopy } from "./glass-list-states-utils";
import { withoutChipTerms } from "./message-list-chips-utils";

const SKELETON_ROWS = 12;

/** Twelve placeholder rows while the first page loads. Decorative: the list itself says it is busy. */
export function GlassListSkeleton() {
	return (
		<div aria-hidden="true" data-glass-skeleton="">
			{Array.from({ length: SKELETON_ROWS }, (_, index) => (
				<div key={index} className="glass-skeleton-row">
					<GlassBone className="glass-bone-dot" />
					<GlassBone style={{ width: `${50 + ((index * 37) % 40)}%` }} />
					<GlassBone style={{ width: `${45 + ((index * 53) % 50)}%` }} />
					<GlassBone className="w-8 justify-self-end" />
				</div>
			))}
		</div>
	);
}

export function GlassListEmpty({
	folder,
	customFolder,
	filtered,
}: {
	folder: MessageFolder;
	customFolder: boolean;
	filtered: boolean;
}) {
	const t = useT();
	const { query, setQuery } = useMailSearch();
	const searched = withoutChipTerms(query).trim();
	const copy = emptyCopy(folder, customFolder, filtered);
	return (
		<GlassEmptyState
			title={searched ? t("No mail matches “{query}”", { query: searched }) : t(copy.title)}
			actions={searched ? <GlassButton onClick={() => setQuery("")}>{t("Clear search")}</GlassButton> : undefined}
		>
			{t(copy.text)}
		</GlassEmptyState>
	);
}
