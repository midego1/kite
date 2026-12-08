"use client";

import { useSyncExternalStore } from "react";
import { applyStoredInboxDesign, chooseInboxView } from "@/components/inbox-design-utils";
import { queueLayoutSave } from "@/components/layout-preferences-client";
import type { LayoutInboxView } from "@/lib/preferences/layout-types";

function subscribe(onChange: () => void) {
	const observer = new MutationObserver(onChange);
	observer.observe(document.documentElement, { attributes: true, attributeFilter: ["data-inbox-view"] });
	return () => observer.disconnect();
}

function readView(): LayoutInboxView {
	return document.documentElement.getAttribute("data-inbox-view") === "lanes" ? "lanes" : "list";
}

/** Saves the view for this browser and the account, and puts it on <html> (`data-inbox-view`). */
export function saveInboxView(view: LayoutInboxView): void {
	chooseInboxView(view);
	queueLayoutSave({ inboxView: view });
	applyStoredInboxDesign();
}

/**
 * The glass mail view's layout as `data-inbox-view` on <html> says (the address of this page load, else this browser's
 * choice, else the account's), and the switch that changes it here and on the account.
 */
export function useInboxView(): [LayoutInboxView, (view: LayoutInboxView) => void] {
	const view = useSyncExternalStore(subscribe, readView, () => "list" as const);
	return [view, saveInboxView];
}
