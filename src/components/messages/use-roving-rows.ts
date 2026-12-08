"use client";

import { useEffect, type RefObject } from "react";
import { logicalArrowKey } from "@/components/interface-direction-utils";
import { adjacentRowIndex } from "./message-list-keyboard-utils";

const CONTROLS = "a[href], button, input, [tabindex]";

function rowsOf(list: HTMLElement): HTMLElement[] {
	return Array.from(list.querySelectorAll<HTMLElement>("[data-message-row]"));
}

function controlsOf(row: HTMLElement): HTMLElement[] {
	return Array.from(row.querySelectorAll<HTMLElement>(CONTROLS));
}

function linkOf(row: HTMLElement | undefined): HTMLElement | null {
	return row?.querySelector<HTMLElement>("a[href]") ?? null;
}

/** The visible control of `row` that `step` away from `target`, or null at either end of the row. */
function controlBeside(row: HTMLElement, target: HTMLElement, step: 1 | -1): HTMLElement | null {
	const controls = controlsOf(row).filter((control) => control.getClientRects().length > 0);
	const index = controls.indexOf(target);
	return index < 0 ? null : (controls[index + step] ?? null);
}

/** Tab and Shift+Tab between a row's controls; past the first or the last one the browser moves on as usual. */
function tabInRow(event: KeyboardEvent, row: HTMLElement, target: HTMLElement) {
	const control = controlBeside(row, target, event.shiftKey ? -1 : 1);
	if (!control) return;
	event.preventDefault();
	control.focus();
}

/**
 * One Tab stop for the whole list (roving tabindex): only the link of the current row is in the tab order. Up and Down
 * move between rows, Left and Right between a row's own controls (checkbox, link, actions, star), mirrored with the
 * interface. The current row is the focused one, else the one last focused, else the open message's, else the first.
 *
 * `tabWithinRow` is for Side by side's lanes, where Left and Right go to the next lane instead: there Tab and
 * Shift+Tab move between the row's controls, and leave the row as usual past its first or last one.
 */
export function useRovingRows(
	listRef: RefObject<HTMLElement | null>,
	enabled: boolean,
	{ tabWithinRow = false }: { tabWithinRow?: boolean } = {},
) {
	useEffect(() => {
		const list = listRef.current;
		if (!enabled || !list) return;
		let cursor: string | null = null;

		const apply = () => {
			const rows = rowsOf(list);
			const current =
				rows.find((row) => row.contains(document.activeElement)) ??
				rows.find((row) => row.dataset.messageRow === cursor) ??
				rows.find((row) => row.querySelector("a[aria-current]")) ??
				rows[0];
			cursor = current?.dataset.messageRow ?? cursor;
			for (const row of rows) {
				const link = linkOf(row);
				for (const control of controlsOf(row)) {
					const tabIndex = row === current && control === link ? 0 : -1;
					if (control.getAttribute("tabindex") !== String(tabIndex)) control.tabIndex = tabIndex;
				}
			}
		};

		const onKeyDown = (event: KeyboardEvent) => {
			if (event.defaultPrevented || event.altKey || event.ctrlKey || event.metaKey) return;
			const target = event.target;
			if (!(target instanceof HTMLElement)) return;
			const row = target.closest<HTMLElement>("[data-message-row]");
			if (!row) return;
			if (tabWithinRow && event.key === "Tab") return tabInRow(event, row, target);
			if (event.shiftKey) return;
			const key = logicalArrowKey(event.key);
			if (key === "ArrowUp" || key === "ArrowDown") {
				const rows = rowsOf(list);
				const link = linkOf(rows[adjacentRowIndex(rows.length, rows.indexOf(row), key === "ArrowDown" ? 1 : -1)]);
				event.preventDefault();
				link?.focus();
				link?.scrollIntoView({ block: "nearest" });
				return;
			}
			if (key !== "ArrowLeft" && key !== "ArrowRight") return;
			const controls = controlsOf(row).filter((control) => control.getClientRects().length > 0);
			const index = controls.indexOf(target);
			if (index < 0) return;
			event.preventDefault();
			controls[adjacentRowIndex(controls.length, index, key === "ArrowRight" ? 1 : -1)]?.focus();
		};

		// A message that opens becomes the current row, unless the focus is already on another one.
		const observer = new MutationObserver((records) => {
			const opened = records.find(
				(record) => record.type === "attributes" && (record.target as Element).hasAttribute("aria-current"),
			);
			if (opened)
				cursor = (opened.target as Element).closest<HTMLElement>("[data-message-row]")?.dataset.messageRow ?? cursor;
			apply();
		});
		observer.observe(list, { childList: true, subtree: true, attributes: true, attributeFilter: ["aria-current"] });
		list.addEventListener("focusin", apply);
		list.addEventListener("keydown", onKeyDown);
		apply();
		return () => {
			observer.disconnect();
			list.removeEventListener("focusin", apply);
			list.removeEventListener("keydown", onKeyDown);
		};
	}, [enabled, listRef, tabWithinRow]);
}
