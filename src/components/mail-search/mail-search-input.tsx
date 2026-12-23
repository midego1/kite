"use client";

import { useEffect, useRef, useState, type ChangeEvent, type KeyboardEvent } from "react";
import { useRouter } from "next/navigation";
import clsx from "clsx";
import { Search, X } from "lucide-react";
import { GlassSearchField } from "@/components/glass/kit/glass-search-field";
import { useGlassInbox } from "@/components/glass/use-glass-inbox";
import { Input } from "@/components/ui/input";
import { useSelectedMailbox } from "@/components/mailbox-provider";
import { withoutChipTerms } from "@/components/messages/message-list-chips-utils";
import { useMailSearch } from "./mail-search-context";
import { panelSearchClass, searchPillClass, searchPillInputClass } from "./search-pill";
import { useShortcuts } from "@/components/shortcuts";
import type { ModuleSearchItem } from "@/lib/search/module-search-types";
import { SearchDropdown } from "./search-dropdown";
import { flattenSections, nextActiveIndex, searchItemKey } from "./search-dropdown-utils";
import { useModuleSearch } from "./use-module-search";
import { useSemanticSearchChip } from "./use-semantic-search-chip";
import { useT } from "@/lib/i18n/use-t";

/** Search by meaning, on or off, for the words in the field. */
function MeaningChip({ on, onChange }: { on: boolean; onChange: (on: boolean) => void }) {
	const t = useT();
	return (
		<button
			type="button"
			onMouseDown={(event) => event.preventDefault()}
			onClick={() => onChange(!on)}
			aria-pressed={on}
			className={clsx(
				"flex shrink-0 items-center gap-1 rounded-md px-1.5 py-0.5 text-xs font-medium transition-colors",
				on
					? "bg-blue-100 text-blue-700 hover:bg-blue-200"
					: "bg-neutral-100 text-neutral-500 hover:bg-neutral-200 hover:text-neutral-900",
			)}
			title={t("Find mail by what it means, not only its exact words")}
		>
			{t("By meaning")}
		</button>
	);
}

/** Back to the list: the row it is on, or the list itself. */
function focusList() {
	const list = document.querySelector<HTMLElement>("[data-glass-collection]");
	(list?.querySelector<HTMLElement>('[data-message-row] a[tabindex="0"]') ?? list)?.focus();
}

/**
 * The mail search. `panel` is the field inside the message list panel (Zero's "Search ⌘K"), always shown;
 * `header` is the top-bar pill that collapses to an icon on phones. In the glass design the panel field is the kit's
 * `GlassSearchField`, where Escape clears the words and then returns to the list, as Enter does; its header shows the
 * field only while it is in use, so it is told when that starts and ends (`onOpenChange`).
 */
export function MailSearchInput({
	variant = "header",
	autoFocus,
	onOpenChange,
}: {
	variant?: "header" | "panel";
	/** Takes the focus as it appears (a press on the header's search button). */
	autoFocus?: boolean;
	/** True once the field has the focus, false when it loses it with nothing to search for. */
	onOpenChange?: (open: boolean) => void;
}) {
	const t = useT();
	const panel = variant === "panel";
	const { input: query, setQuery } = useMailSearch();
	const { openCommandPalette, shortcutsEnabled, shortcutsPreferenceLoading } = useShortcuts();
	const showShortcutHints = shortcutsEnabled && !shortcutsPreferenceLoading;
	// On phones the field is an icon until tapped, then covers the header at full width.
	const [expanded, setExpanded] = useState(false);
	const inputRef = useRef<HTMLInputElement>(null);
	const router = useRouter();
	const sections = useModuleSearch(query);
	const [focused, setFocused] = useState(false);
	// The text whose results were closed by Escape or a pick; typing again brings the dropdown back.
	const [closedFor, setClosedFor] = useState<string | null>(null);
	const [active, setActive] = useState(-1);
	const items = flattenSections(sections);
	const open = focused && items.length > 0 && closedFor !== query;
	const [semanticOn, setSemanticOn] = useSemanticSearchChip();
	const { semanticSearchAvailable } = useSelectedMailbox();
	const glass = useGlassInbox() && panel;

	function pick(item: ModuleSearchItem) {
		setClosedFor(query);
		inputRef.current?.blur();
		router.push(item.href);
	}

	/** The glass field's own keys while no module result list is open. */
	function onFieldKey(event: KeyboardEvent<HTMLInputElement>) {
		if (event.nativeEvent.isComposing || (event.key !== "Escape" && event.key !== "Enter")) return;
		event.preventDefault();
		if (event.key === "Escape" && query) return setQuery("");
		inputRef.current?.blur();
		focusList();
	}

	function onKeyDown(event: KeyboardEvent<HTMLInputElement>) {
		if (!open) {
			if (glass) onFieldKey(event);
			return;
		}
		if (event.key === "ArrowDown" || event.key === "ArrowUp") {
			event.preventDefault();
			setActive(nextActiveIndex(active, items.length, event.key));
		} else if (event.key === "Escape") {
			setClosedFor(query);
		} else if (event.key === "Enter" && items[active]) {
			// Without a highlighted row, Enter leaves the mail search it already runs untouched.
			event.preventDefault();
			pick(items[active]);
		}
	}

	useEffect(() => {
		if (expanded) inputRef.current?.focus();
	}, [expanded]);

	const field = {
		onFocus: () => {
			setFocused(true);
			onOpenChange?.(true);
		},
		onBlur: () => {
			setFocused(false);
			setExpanded(false);
			// Another window took the focus: the field still has it when this one is back.
			if (document.activeElement === inputRef.current) return;
			if (!withoutChipTerms(query).trim()) onOpenChange?.(false);
		},
		onKeyDown,
		value: query,
		onChange: (event: ChangeEvent<HTMLInputElement>) => {
			setActive(-1);
			setClosedFor(null);
			setQuery(event.target.value);
		},
	};
	const results = open && (
		<SearchDropdown sections={sections} activeKey={items[active] ? searchItemKey(items[active]) : null} onPick={pick} />
	);

	const meaning = semanticSearchAvailable && <MeaningChip on={semanticOn} onChange={setSemanticOn} />;

	if (glass) {
		return (
			<GlassSearchField
				{...field}
				ref={inputRef}
				autoFocus={autoFocus}
				data-search-field=""
				placeholder={t("Search mail")}
				clearLabel={t("Clear search")}
				onClear={() => setQuery("")}
				shortcutKey={showShortcutHints ? "/" : undefined}
				extra={meaning}
				containerProps={{ "data-testid": "mail-search-panel" }}
			>
				{results}
			</GlassSearchField>
		);
	}

	return (
		<>
			<button
				type="button"
				onClick={() => setExpanded(true)}
				hidden={panel}
				aria-label={t("Search mail")}
				className={clsx(
					"ms-auto flex h-10 w-10 shrink-0 items-center justify-center rounded-full hover:bg-neutral-200 md:hidden",
					query ? "bg-blue-100 text-blue-700" : "text-neutral-600",
					expanded && "hidden",
				)}
			>
				<Search className="h-5 w-5" />
			</button>
			<div
				data-testid="mail-search-panel"
				className={clsx(
					panel ? panelSearchClass : searchPillClass,
					"relative",
					!panel && "md:flex",
					!panel &&
						(expanded
							? "flex max-md:fixed max-md:inset-x-2 max-md:top-2 max-md:z-[60] max-md:shadow-md"
							: "max-md:hidden"),
				)}
			>
				<Search className="h-4 w-4 shrink-0" />
				<Input
					{...field}
					ref={inputRef}
					data-search-field=""
					dir="auto"
					placeholder={showShortcutHints ? t("Search mail (press / to focus)") : t("Search mail")}
					className={searchPillInputClass}
				/>
				{query ? (
					<>
						{meaning}
						<button
							type="button"
							onMouseDown={(event) => event.preventDefault()}
							onClick={() => setQuery("")}
							className="rounded-full p-1 text-neutral-500 hover:bg-blue-100 hover:text-neutral-800"
							aria-label={t("Clear search")}
						>
							<X className="h-4 w-4" />
						</button>
					</>
				) : showShortcutHints ? (
					<button
						type="button"
						onClick={openCommandPalette}
						className="hidden sm:flex items-center gap-1 rounded-md bg-neutral-100 px-1.5 py-0.5 text-xs font-medium text-neutral-500 transition-colors hover:bg-neutral-200 hover:text-neutral-900"
						title={t("Open Command Palette (⌘K)")}
					>
						<span className="text-[11px] font-mono">⌘K</span>
					</button>
				) : null}
				{results}
			</div>
		</>
	);
}
