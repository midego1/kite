"use client";

import { useMemo, useState, type ReactNode } from "react";
import type { MessageSlotContext, ModuleClient } from "@/components/modules/client-registry-types";
import { useModules } from "@/components/modules/modules-context";
import { useSlotEntries } from "@/components/modules/use-slot-entries";
import { CLIENT_MODULES } from "@/lib/modules/client-data";
import { listMessageSlots } from "@/lib/modules/composer-slot-utils";

const pickMessageSlot = (client: ModuleClient, slotId: string) => client.messageSlots?.[slotId];

/**
 * The message commands of enabled modules, which the command palette lists. A module's chunk loads the first time one
 * of its commands runs; `overlays` renders its dialog. Slot components receive only the message and mailbox ids.
 */
export function useMessageMenuSlots(context: MessageSlotContext): {
	overlays: ReactNode;
	/** The declared entries, whether or not their code has loaded, for the command palette. */
	slots: ReturnType<typeof listMessageSlots>;
	/** Opens an entry's dialog, loading its code first. */
	open: (slotId: string) => void;
} {
	const { modules } = useModules();
	const slots = useMemo(() => listMessageSlots(CLIENT_MODULES, modules, "message-menu"), [modules]);
	const [everOpened, setEverOpened] = useState(false);
	const loaded = useSlotEntries(slots, everOpened, pickMessageSlot);
	const [openOverlay, setOpenOverlay] = useState<string | null>(null);
	const ready = slots.flatMap((slot) => (loaded[slot.id] ? [{ slot, entry: loaded[slot.id] }] : []));
	const { messageId, mailboxId } = context;

	const open = (slotId: string) => {
		setEverOpened(true);
		setOpenOverlay(slotId);
	};

	return {
		slots,
		open,
		overlays: ready.map(({ slot, entry }) => (
			<entry.Overlay
				key={slot.id}
				messageId={messageId}
				mailboxId={mailboxId}
				open={openOverlay === slot.id}
				onOpenChange={(open) => setOpenOverlay(open ? slot.id : null)}
			/>
		)),
	};
}
