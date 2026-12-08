"use client";

import { useSyncExternalStore } from "react";
import { applyStoredInboxDesign, chooseInboxView, oneMailboxLeavesLanes } from "@/components/inbox-design-utils";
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
 * For every way of choosing one mailbox (the rail, the account menu, the classic switcher, the command palette):
 * Side by side gives way to that mailbox's list, also from a user folder, whose way back to the Inbox would
 * otherwise open the lanes again.
 */
export function showOneMailboxAsList(): void {
	if (oneMailboxLeavesLanes()) saveInboxView("list");
}

function subscribeNever() {
	return () => {};
}

function readList(): LayoutInboxView {
	return "list";
}

/**
 * The glass mail view's layout as `data-inbox-view` on <html> says (the address of this page load, else this browser's
 * choice, else the account's), and the switch that changes it here and on the account. With `watch` off (the classic
 * design, a user folder) it is "list" and nothing is observed, so the classic mail views carry no extra subscription.
 */
export function useInboxView(watch = true): [LayoutInboxView, (view: LayoutInboxView) => void] {
	const view = useSyncExternalStore(watch ? subscribe : subscribeNever, watch ? readView : readList, readList);
	return [view, saveInboxView];
}
