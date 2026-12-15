"use client";

import { Mail, Star } from "lucide-react";
import { useMailSearch } from "@/components/mail-search/mail-search-context";
import { FilterChip } from "@/components/ui/filter-chip";
import { useT } from "@/lib/i18n/use-t";
import type { MessageListHeaderProps } from "./message-list-header-types";
import { hasSearchTerm, toggleSearchTerm } from "./message-list-chips-utils";

/**
 * The two quick filters: unread mail (where the folder has it) and starred mail (a search term the server
 * understands). Pressing one again turns it off. Everything else is a search term or a folder in the sidebar.
 */
export function MessageListChips({ filter }: Pick<MessageListHeaderProps, "filter">) {
	const t = useT();
	const { input: query, setQuery } = useMailSearch();
	const unread = filter?.value === "unread";
	return (
		// Each chip keeps its whole label: in a list too narrow for both, the second one wraps.
		<div role="group" aria-label={t("Show")} className="flex flex-wrap items-center gap-2">
			{filter && (
				<FilterChip
					active={unread}
					icon={Mail}
					label={t("Unread")}
					onClick={() => filter.onChange(unread ? "all" : "unread")}
				/>
			)}
			<FilterChip
				active={hasSearchTerm(query, "is:starred")}
				icon={Star}
				label={t("Starred")}
				onClick={() => setQuery(toggleSearchTerm(query, "is:starred"))}
			/>
		</div>
	);
}
