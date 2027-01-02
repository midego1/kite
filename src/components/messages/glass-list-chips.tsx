"use client";

import clsx from "clsx";
import { GlassIcon } from "@/components/glass/kit/glass-icon";
import { useMailSearch } from "@/components/mail-search/mail-search-context";
import { Tooltip } from "@/components/ui/tooltip";
import { useT } from "@/lib/i18n/use-t";
import { hasSearchTerm, toggleSearchTerm } from "./message-list-chips-utils";
import type { MessageListHeaderProps } from "./message-list-header-types";

/** Past this the chip says "99+", as the menu does; the mailbox's tab has the whole number. */
const CHIP_MAX = 99;

/**
 * The glass list's two quick filters beside its title: the unread count, which shows only unread mail when pressed, and
 * the star for starred mail. The unread chip is as wide as its widest text from the start, so the number arriving moves
 * nothing.
 */
export function GlassListChips({ filter, unread }: Pick<MessageListHeaderProps, "filter"> & { unread: number }) {
	const t = useT();
	const { input, setQuery } = useMailSearch();
	const unreadOnly = filter?.value === "unread";
	return (
		<div role="group" aria-label={t("Show")} className="glass-chips">
			{filter && (
				<Tooltip label={t("Show only unread mail")}>
					<button
						type="button"
						className="glass-chip"
						aria-pressed={unreadOnly}
						onClick={() => filter.onChange(unreadOnly ? "all" : "unread")}
					>
						<span>{unread > 0 ? t("{count} unread", { count: unread > CHIP_MAX ? "99+" : unread }) : t("Unread")}</span>
						<span aria-hidden="true" className="glass-chip-room">
							{t("{count} unread", { count: "99+" })}
						</span>
					</button>
				</Tooltip>
			)}
			<Tooltip label={t("Show only starred mail")}>
				<button
					type="button"
					className={clsx("glass-chip", "is-icon")}
					aria-label={t("Starred")}
					aria-pressed={hasSearchTerm(input, "is:starred")}
					onClick={() => setQuery(toggleSearchTerm(input, "is:starred"))}
				>
					<GlassIcon name="star" />
				</button>
			</Tooltip>
		</div>
	);
}
