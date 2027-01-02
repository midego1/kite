"use client";

import type { MessageFolder } from "@/hooks/types";
import { useT } from "@/lib/i18n/use-t";
import type { MessageKey } from "@/lib/i18n/i18n-types";
import { GlassListHeader } from "./glass-list-header";
import { countedTotal } from "./glass-list-header-utils";
import { GlassListEmpty, GlassListSkeleton } from "./glass-list-states";
import { MessageListHeader } from "./message-list-header";
import type { MessageListHeaderProps } from "./message-list-header-types";

type HeaderCounts = {
	grouped: boolean;
	/** A search or a filter shows part of the folder, so the folder's own counts would not match. */
	filtered: boolean;
	total: number;
	folderTotal: number;
	folderUnread: number;
	loading: boolean;
	checkedAt: number | null;
};

/** The header of the design in use. */
export function FolderListHeader({
	glass,
	header,
	counts,
}: {
	glass: boolean;
	header: MessageListHeaderProps;
	counts: HeaderCounts;
}) {
	if (!glass) return <MessageListHeader {...header} />;
	const { grouped, filtered, total, folderTotal, folderUnread, loading, checkedAt } = counts;
	return (
		<GlassListHeader
			{...header}
			folderUnread={folderUnread}
			counts={{
				unit: grouped ? "conversations" : "messages",
				total: countedTotal({ grouped, filtered, total, folderTotal }),
				unread: filtered ? 0 : folderUnread,
				loading,
				checkedAt,
			}}
		/>
	);
}

type ListStateProps = {
	glass: boolean;
	skeleton: boolean;
	loading: boolean;
	count: number;
	folder: MessageFolder;
	customFolder: boolean;
	emptyText: MessageKey;
	searching: boolean;
	filtered: boolean;
	/** The server refused the list: a mailbox that was removed, or that the user no longer has access to. */
	unavailable: boolean;
};

/** What stands where the rows would: placeholders while the glass list first loads, and why a list is empty. */
export function FolderListState(props: ListStateProps) {
	const t = useT();
	if (props.skeleton) return <GlassListSkeleton />;
	if (props.loading || props.count > 0) return null;
	if (props.glass)
		return (
			<GlassListEmpty
				folder={props.folder}
				customFolder={props.customFolder}
				filtered={props.filtered}
				unavailable={props.unavailable}
			/>
		);
	return (
		<div className="px-6 py-4">
			{!props.searching && (
				<p aria-hidden="true" className="font-script text-3xl text-blue-600">
					{t("All clear.")}
				</p>
			)}
			<p className="text-sm text-neutral-500">
				{props.searching ? t("No messages match these filters") : t(props.emptyText)}
			</p>
		</div>
	);
}
