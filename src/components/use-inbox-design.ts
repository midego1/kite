"use client";

import { useSyncExternalStore } from "react";
import { applyStoredInboxDesign, chooseInboxDesign, readInboxDesignChoice } from "@/components/inbox-design-utils";
import { queueLayoutSave } from "@/components/layout-preferences-client";
import { LAYOUT_PREFERENCES_APPLIED_EVENT } from "@/components/layout-preferences-utils";
import type { LayoutInboxDesign } from "@/lib/preferences/layout-types";

const INBOX_DESIGN_CHANGED_EVENT = "kite:inbox-design-changed";

function subscribe(onChange: () => void) {
	const events = [INBOX_DESIGN_CHANGED_EVENT, LAYOUT_PREFERENCES_APPLIED_EVENT, "storage"];
	for (const event of events) window.addEventListener(event, onChange);
	return () => {
		for (const event of events) window.removeEventListener(event, onChange);
	};
}

function save(design: LayoutInboxDesign) {
	chooseInboxDesign(design);
	queueLayoutSave({ inboxDesign: design });
	applyStoredInboxDesign();
	window.dispatchEvent(new Event(INBOX_DESIGN_CHANGED_EVENT));
}

/** The inbox design chosen for this browser, and the switch that changes it here and on the account. */
export function useInboxDesign(): [LayoutInboxDesign, (design: LayoutInboxDesign) => void] {
	const design = useSyncExternalStore(subscribe, readInboxDesignChoice, () => "classic" as const);
	return [design, save];
}
