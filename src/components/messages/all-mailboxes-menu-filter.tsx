"use client";

import * as DropdownMenu from "@radix-ui/react-dropdown-menu";
import { Check, ChevronRight, Inbox } from "lucide-react";
import { useSelectedMailbox } from "@/components/mailbox-provider";
import { getMailboxAddress, getMailboxName } from "@/components/mailbox-selector-utils";
import { useT } from "@/lib/i18n/use-t";
import { visibleMailboxIds } from "@/lib/mailboxes/scope-utils";

/**
 * "Show in All mailboxes" as a part of the list's menu, while all of them are listed: which mailboxes the view takes
 * in. The last one cannot be unchecked, and choosing keeps the menu open for the next.
 */
export function AllMailboxesMenuFilter({ itemClassName }: { itemClassName: string }) {
	const t = useT();
	const { mailboxes, allMailboxes, hiddenMailboxIds, setHiddenMailboxIds } = useSelectedMailbox();
	if (!allMailboxes) return null;
	const ids = mailboxes.map((mailbox) => mailbox.id);
	const visible = new Set(visibleMailboxIds(ids, hiddenMailboxIds));
	return (
		<DropdownMenu.Sub>
			<DropdownMenu.SubTrigger className={itemClassName}>
				<Inbox className="h-4 w-4" aria-hidden="true" />
				<span className="flex-1">{t("Show in All mailboxes")}</span>
				<ChevronRight className="h-4 w-4 rtl:-scale-x-100" aria-hidden="true" />
			</DropdownMenu.SubTrigger>
			<DropdownMenu.Portal>
				<DropdownMenu.SubContent
					collisionPadding={8}
					aria-label={t("Show in All mailboxes")}
					className="ui-menu z-[131] max-h-[60vh] w-64 max-w-[calc(100vw-2rem)] overflow-y-auto rounded-xl border border-neutral-200 bg-white p-1 shadow-lg"
				>
					{mailboxes.map((mailbox) => {
						const checked = visible.has(mailbox.id);
						return (
							<DropdownMenu.CheckboxItem
								key={mailbox.id}
								checked={checked}
								disabled={checked && visible.size === 1}
								title={getMailboxAddress(mailbox)}
								aria-label={t("Show {mailbox} in All mailboxes", { mailbox: getMailboxAddress(mailbox) })}
								onSelect={(event) => event.preventDefault()}
								onCheckedChange={(next) =>
									setHiddenMailboxIds(ids.filter((id) => (id === mailbox.id ? !next : !visible.has(id))))
								}
								className={itemClassName}
							>
								<span className="flex h-4 w-4 items-center justify-center">
									<DropdownMenu.ItemIndicator>
										<Check className="h-4 w-4" aria-hidden="true" />
									</DropdownMenu.ItemIndicator>
								</span>
								<span dir="auto" className="min-w-0 flex-1 truncate">
									{getMailboxName(mailbox)}
								</span>
							</DropdownMenu.CheckboxItem>
						);
					})}
				</DropdownMenu.SubContent>
			</DropdownMenu.Portal>
		</DropdownMenu.Sub>
	);
}
