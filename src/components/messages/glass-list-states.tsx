"use client";

import { useT } from "@/lib/i18n/use-t";
import type { MessageFolder } from "@/hooks/types";
import { emptyCopy } from "./glass-list-states-utils";

const SKELETON_ROWS = 12;

/** Twelve placeholder rows while the first page loads. Decorative: the list itself says it is busy. */
export function GlassListSkeleton() {
	return (
		<div aria-hidden="true" data-glass-skeleton="">
			{Array.from({ length: SKELETON_ROWS }, (_, index) => (
				<div key={index} className="glass-skeleton-row">
					<span className="glass-bone glass-bone-dot" />
					<span className="glass-bone" style={{ width: `${50 + ((index * 37) % 40)}%` }} />
					<span className="glass-bone" style={{ width: `${45 + ((index * 53) % 50)}%` }} />
					<span className="glass-bone w-8 justify-self-end" />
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
	const copy = emptyCopy(folder, customFolder, filtered);
	return (
		<div className="glass-empty">
			<h2>{t(copy.title)}</h2>
			<p>{t(copy.text)}</p>
		</div>
	);
}
