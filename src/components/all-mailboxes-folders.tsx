"use client";

import { useSelectedMailbox } from "@/components/mailbox-provider";
import { getMailboxAddress, getMailboxName } from "@/components/mailbox-selector-utils";
import { Label } from "@/components/ui/label";
import { Select } from "@/components/ui/select";
import { useFoldersByMailbox } from "@/components/messages/use-mailbox-folders";
import type { MessageCounts } from "@/hooks/types";
import { FolderNavItem } from "./folders/folder-nav-item";
import { LabelDot } from "./messages/label-dot";
import { useMailboxLabelColor } from "./messages/use-label-colors";
import { ReorderableList } from "./reorderable-list";
import type { FolderTarget } from "./use-all-mailboxes-nav";
import { useT } from "@/lib/i18n/use-t";

/**
 * User folders in the All mailboxes view: each mailbox's folders under its name, each group in its
 * own reorderable list, so a folder is never dragged into another mailbox's group.
 */
export function AllMailboxesFolders({
	customFolderCounts,
	minimal,
	onlyFolderId,
}: {
	customFolderCounts: MessageCounts["customFolders"];
	minimal: boolean;
	/** While the section is folded: the open folder's id, or null for none. Absent lists every folder. */
	onlyFolderId?: string | null;
}) {
	const t = useT();
	const { viewMailboxes } = useSelectedMailbox();
	const colorOf = useMailboxLabelColor();
	const foldersByMailbox = useFoldersByMailbox(viewMailboxes.map((mailbox) => mailbox.id));
	const groups = viewMailboxes
		.map((mailbox) => ({ mailbox, folders: foldersByMailbox.get(mailbox.id) ?? [] }))
		.filter((group) =>
			onlyFolderId === undefined
				? group.folders.length > 0
				: group.folders.some((folder) => folder.id === onlyFolderId),
		);

	if (groups.length === 0) {
		return minimal || onlyFolderId !== undefined ? null : (
			<div className="mx-6 rounded-lg border border-dashed border-neutral-200 px-3 py-3 text-xs text-neutral-500">
				{t("No folders yet")}
			</div>
		);
	}
	return (
		<>
			{groups.map(({ mailbox, folders }) => (
				<div key={mailbox.id} role="group" aria-label={t("{mailbox} folders", { mailbox: getMailboxName(mailbox) })}>
					{!minimal && (
						<p className="flex items-center gap-1.5 truncate px-6 pb-0.5 pt-2 text-xs font-medium text-neutral-500">
							<LabelDot color={colorOf(mailbox.id).value} />
							<span className="truncate">{getMailboxName(mailbox)}</span>
						</p>
					)}
					<ReorderableList
						storageKey={`kite:nav:layout:folders:${mailbox.id}`}
						enabled={!minimal}
						lists={[
							{
								id: "folders",
								visibleIds: (ordered) =>
									onlyFolderId === undefined ? ordered : ordered.filter((id) => id === onlyFolderId),
								items: folders.map((folder) => ({
									id: folder.id,
									node: (
										<FolderNavItem
											folder={folder}
											unread={customFolderCounts[folder.id]?.unread}
											canManage={(mailbox.permission ?? "full_access") === "full_access"}
										/>
									),
								})),
							},
						]}
					/>
				</div>
			))}
		</>
	);
}

/** The create-folder dialog's mailbox picker, shown in All mailboxes only. */
export function FolderMailboxField({ target }: { target: FolderTarget }) {
	const t = useT();
	if (target.choices.length === 0) return null;
	return (
		<div className="space-y-2">
			<Label htmlFor="folderMailbox">{t("Mailbox")}</Label>
			<Select id="folderMailbox" value={target.mailboxId ?? ""} onChange={(event) => target.choose(event.target.value)}>
				{target.choices.map((mailbox) => (
					<option key={mailbox.id} value={mailbox.id}>
						{getMailboxAddress(mailbox)}
					</option>
				))}
			</Select>
		</div>
	);
}
