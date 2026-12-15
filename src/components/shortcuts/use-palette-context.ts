"use client";

import { useContext, useMemo, useSyncExternalStore } from "react";
import { ListChecks, MailOpen } from "lucide-react";
import { useMailboxFolders } from "@/components/messages/use-mailbox-folders";
import { useT } from "@/lib/i18n/use-t";
import { MESSAGE_MOVE_PAGE, messageContextItems, selectionContextItems } from "./context-items";
import { PaletteRegistryContext } from "./palette-registry";
import { createPaletteRegistry } from "./palette-registry-utils";
import type { PaletteCategory } from "./palette-types";

/** Stands in where no provider mounted a registry: nothing is selected or open. */
const NO_REGISTRY = createPaletteRegistry();

/**
 * What the views behind the palette offer: rows and categories for the selection and the open message. The open
 * message's folders are only listed on its "Move to" page, so nothing asks for them until that page is open.
 */
export function usePaletteContext(openPageId: string | null) {
	const t = useT();
	const registry = useContext(PaletteRegistryContext) ?? NO_REGISTRY;
	const version = useSyncExternalStore(registry.subscribe, registry.version, registry.version);
	const moveMailboxId = openPageId === MESSAGE_MOVE_PAGE ? registry.all("message")[0]?.mailboxId : undefined;
	const folders = useMailboxFolders(moveMailboxId ?? undefined);
	return useMemo(() => {
		const selection = selectionContextItems(registry);
		const message = messageContextItems(registry, folders);
		const categories: PaletteCategory[] = [];
		if (selection.length) categories.push({ id: "selection", label: t("Selected messages"), icon: ListChecks });
		if (message.length) categories.push({ id: "message", label: t("This message"), icon: MailOpen });
		return {
			contextItems: [...selection, ...message],
			contextCategories: categories,
			tour: registry.all("tour")[0],
		};
		// `version` stands for everything the registry holds.
		// eslint-disable-next-line react-hooks/exhaustive-deps
	}, [registry, version, folders, t]);
}
