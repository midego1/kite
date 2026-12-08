"use client";

import React, { useCallback, useId, useMemo, useRef, useState } from "react";
import * as DialogPrimitive from "@radix-ui/react-dialog";
import { ChevronLeft, Loader2, Search, X } from "lucide-react";
import { useRouter } from "next/navigation";
import toast from "react-hot-toast";
import { handOffMailSearch, useOptionalMailSearch } from "@/components/mail-search/mail-search-context";
import { useSelectedMailbox } from "@/components/mailbox-provider";
import { formatMessageListTimestamp } from "@/components/messages/utils";
import { resolveNavIcon } from "@/components/modules/client-registry";
import { useModules } from "@/components/modules/modules-context";
import { searchNavAcrossModes } from "@/components/settings/section-nav-utils";
import { useReturnFocus } from "@/components/ui/use-return-focus";
import { useCurrentUser } from "@/hooks/use-current-user";
import { useT } from "@/lib/i18n/use-t";
import { CLIENT_MODULES } from "@/lib/modules/client-data";
import { CommandParamForm } from "./command-palette-params";
import { filterCommands } from "./command-palette-utils";
import { useDisplayCommands } from "./display-commands";
import { PaletteFooter, PaletteResults, optionId } from "./palette-results";
import { PaletteSidebar, categoryTabId } from "./palette-sidebar";
import type { PaletteCategoryId, PaletteItem, PaletteRemoteResults } from "./palette-types";
import type { PaletteKeyTarget } from "./palette-utils";
import {
	categoryForDigit,
	clampActive,
	commandHrefs,
	commandItems,
	contactItem,
	countItems,
	groupItems,
	isComposingKey,
	listCategories,
	matchesQuery,
	messageItem,
	moveActive,
	planPaletteKey,
	sectionItems,
	settingsItems,
} from "./palette-utils";
import { usePaletteContext } from "./use-palette-context";
import { usePaletteSearch } from "./use-palette-search";
import type { CommandItem } from "./types";

interface CommandPaletteProps {
	isOpen: boolean;
	onClose: () => void;
	commands: CommandItem[];
	/** Opens "What's new", which outlives the palette; no row for it without this. */
	onShowChangelog?: () => void;
}

const PALETTE_PLACEHOLDER = "Search mail, contacts, pages…";

type Navigate = (href: string) => void;

/**
 * Every row for the query: what applies to the selection and the open message, the commands, the Settings pages the
 * user may open, the display choices, then what the searches answered.
 */
function usePaletteItems(
	commands: CommandItem[],
	query: string,
	remote: PaletteRemoteResults,
	navigate: Navigate,
	openContact: (email: string) => void,
	context: readonly PaletteItem[],
	display: readonly PaletteItem[],
): PaletteItem[] {
	const user = useCurrentUser();
	const { modules } = useModules();
	return useMemo(() => {
		const matching = filterCommands(commands, query);
		const settings = settingsItems(
			searchNavAcrossModes(query, user, "settings", modules),
			commandHrefs(commands),
			navigate,
		);
		const messages = (remote.messages?.items ?? []).map((row) =>
			messageItem(row, navigate, formatMessageListTimestamp),
		);
		const contacts = (remote.contacts?.items ?? []).map((row) => contactItem(row, openContact));
		const records = remote.sections.flatMap((section) => {
			const source = CLIENT_MODULES.find((entry) => entry.id === section.moduleId);
			return sectionItems(section, source ? resolveNavIcon(source.nav[0]?.icon ?? "") : undefined, navigate);
		});
		const matches = (item: PaletteItem) => matchesQuery(item, query);
		return [
			...context.filter(matches),
			...commandItems(matching),
			...settings,
			...display.filter(matches),
			...messages,
			...contacts,
			...records,
		];
	}, [commands, query, user, modules, remote, navigate, openContact, context, display]);
}

/**
 * Cmd+K: a floating search box over a two-column panel. The left column lists the categories (Pages,
 * Messages, Contacts, Actions, Settings and the modules that are on) with a number key and a count each;
 * the right lists the matching rows under their headings. Commands come from core and the enabled
 * modules; mail, contacts and module records are searched as the user types. A command with parameters
 * asks for them before it runs.
 */
function CommandPaletteDialog({ onClose, commands, onShowChangelog }: Omit<CommandPaletteProps, "isOpen">) {
	const router = useRouter();
	const { modules } = useModules();
	const { mailboxScope } = useSelectedMailbox();
	const mailSearch = useOptionalMailSearch();
	const t = useT();
	const returnFocus = useReturnFocus();
	const inputRef = useRef<HTMLInputElement>(null);
	const listboxId = useId();
	const [query, setQuery] = useState("");
	const [category, setCategory] = useState<PaletteCategoryId>("all");
	const [active, setActive] = useState(0);
	const [pending, setPending] = useState<PaletteItem | null>(null);
	const [values, setValues] = useState<Record<string, string>>({});
	const [paramError, setParamError] = useState<string | null>(null);
	// The row whose choices are listed (Move to, Snooze, a display setting).
	const [pageId, setPageId] = useState<string | null>(null);
	// Said to screen readers: the rows change under a search box that keeps the focus.
	const [announcement, setAnnouncement] = useState("");
	// Chosen, and run once the dialog has closed.
	const afterClose = useRef<PaletteItem | null>(null);

	const navigate = useCallback<Navigate>((href) => router.push(href), [router]);
	const openContact = useCallback(
		(email: string) => {
			const search = `from:${email}`;
			// The inbox may mount a fresh mail search (from Settings, or from the calendar's own); it reads the note.
			handOffMailSearch(search);
			mailSearch?.setQuery(search);
			router.push(`/inbox?q=${encodeURIComponent(search)}`);
		},
		[mailSearch, router],
	);

	const { contextItems, contextCategories, tour } = usePaletteContext(pageId);
	const display = useDisplayCommands(onShowChangelog, tour);
	const page = pageId ? [...contextItems, ...display].find((item) => item.id === pageId) : undefined;

	const remote = usePaletteSearch(page ? "" : query, mailboxScope);
	const rootItems = usePaletteItems(commands, query.trim(), remote, navigate, openContact, contextItems, display);
	const items = useMemo(
		() => (page?.children ? page.children.filter((item) => matchesQuery(item, query)) : rootItems),
		[page, query, rootItems],
	);
	const categories = useMemo(
		() => listCategories(CLIENT_MODULES, modules, commands, resolveNavIcon, contextCategories),
		[modules, commands, contextCategories],
	);
	const counts = useMemo(
		() => countItems(items, categories, { messages: remote.messages?.total, contacts: remote.contacts?.total }),
		[items, categories, remote.messages?.total, remote.contacts?.total],
	);
	// A page lists its own choices, whichever category it was opened from.
	const shownCategory = page ? "all" : category;
	const groups = useMemo(() => groupItems(items, categories, shownCategory), [items, categories, shownCategory]);
	const flat = useMemo(() => groups.flatMap((group) => group.items), [groups]);
	const activeIndex = clampActive(active, flat.length);
	const activeItem = activeIndex >= 0 ? flat[activeIndex] : undefined;

	const openPage = (item: PaletteItem | null) => {
		setPageId(item?.id ?? null);
		setAnnouncement(item ? t("Choices for {page}", { page: item.title }) : t("Back to the commands"));
		setQuery("");
		setActive(0);
		inputRef.current?.focus();
	};

	const report = (result: ReturnType<PaletteItem["perform"]>) =>
		void Promise.resolve(result).then((message) => {
			if (typeof message === "string") toast.error(message);
		});

	const select = (item: PaletteItem) => {
		if (item.children) {
			openPage(item);
			return;
		}
		if (item.params?.length) {
			setPending(item);
			setValues(Object.fromEntries(item.params.map((field) => [field.name, field.initialValue ?? ""])));
			setParamError(null);
			return;
		}
		if (item.afterClose) {
			afterClose.current = item;
			onClose();
			return;
		}
		const result = item.perform();
		onClose();
		report(result);
	};

	const onCloseAutoFocus = (event: Event) => {
		returnFocus.onCloseAutoFocus(event);
		const item = afterClose.current;
		afterClose.current = null;
		// A microtask later, so that Radix's own focus return cannot take focus from what the action opens.
		if (item) queueMicrotask(() => report(item.perform()));
	};

	const submitParams = async () => {
		if (!pending) return;
		const entered = Object.fromEntries(Object.entries(values).filter(([, value]) => value.trim() !== ""));
		const message = await pending.perform(entered);
		if (typeof message === "string") setParamError(message);
		else onClose();
	};

	const chooseCategory = (id: PaletteCategoryId) => {
		setCategory(id);
		setPageId(null);
		setAnnouncement("");
		setActive(0);
	};

	/** Backspace in an empty search box goes back from a page of choices. */
	const leavesPage = (event: React.KeyboardEvent, inInput: boolean) =>
		event.key === "Backspace" && inInput && query === "" && !!page && !pending;

	// One handler for the whole dialog; `planPaletteKey` says what a key does where (the sidebar handles its
	// own arrows first). Handled keys stop here so the page's own shortcuts never see them.
	const onKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
		if (event.defaultPrevented) return;
		const input = inputRef.current;
		const target = event.target instanceof HTMLElement ? event.target : null;
		const role = target?.getAttribute("role");
		if (leavesPage(event, target === input)) {
			event.preventDefault();
			openPage(null);
			return;
		}
		const where: PaletteKeyTarget =
			target === input ? "input" : role === "listbox" ? "list" : role === "tab" ? "tab" : "other";
		const plan = planPaletteKey(
			{ ...event, isComposing: isComposingKey(event.nativeEvent) },
			{ target: where, pending: pending !== null, queryEmpty: query === "" },
		);
		switch (plan.action) {
			case "submit":
				event.preventDefault();
				void submitParams();
				return;
			case "category": {
				const next = categoryForDigit(categories, plan.digit);
				if (!next) return;
				event.preventDefault();
				event.stopPropagation();
				chooseCategory(next);
				// From the sidebar the focus follows the chosen tab, as the arrow keys would have moved it.
				if (where === "tab") document.getElementById(categoryTabId(listboxId, next))?.focus();
				return;
			}
			case "move":
				event.preventDefault();
				event.stopPropagation();
				setActive(moveActive(activeIndex, flat.length, plan.key));
				return;
			case "open":
				event.preventDefault();
				event.stopPropagation();
				if (activeItem) select(activeItem);
				return;
			case "type":
				event.stopPropagation();
				input?.focus();
				return;
			case "shield":
				event.stopPropagation();
				return;
			default:
				return;
		}
	};

	return (
		<DialogPrimitive.Root
			open
			onOpenChange={(open) => {
				if (!open) onClose();
			}}
		>
			<DialogPrimitive.Portal>
				<DialogPrimitive.Overlay className="dialog-overlay fixed inset-0 z-50 bg-black/40 backdrop-blur-xs" />
				<DialogPrimitive.Content
					aria-describedby={undefined}
					onOpenAutoFocus={returnFocus.onOpenAutoFocus}
					onCloseAutoFocus={onCloseAutoFocus}
					onEscapeKeyDown={(event) => {
						// Escape leaves the parameter form, then a page of choices, before it closes the palette.
						if (pending) setPending(null);
						else if (page) openPage(null);
						else return;
						event.preventDefault();
					}}
					onKeyDown={onKeyDown}
					data-testid="command-palette"
					className="dialog-content fixed inset-0 z-50 flex flex-col focus:outline-none md:inset-auto md:left-1/2 md:top-[10vh] md:w-[min(60rem,calc(100vw-2rem))] md:-translate-x-1/2 md:gap-3"
				>
					<DialogPrimitive.Title className="sr-only">Command palette</DialogPrimitive.Title>
					{/* Mounted with the dialog, so that a change of its words is announced. */}
					<div aria-live="polite" className="sr-only" data-palette-announcement>
						{announcement}
					</div>
					<div className="ui-palette-bar flex h-14 shrink-0 items-center gap-3 border-b border-neutral-200 bg-white px-4 md:rounded-full md:border md:px-5 md:shadow-2xl">
						<Search className="h-5 w-5 shrink-0 text-neutral-400" aria-hidden="true" />
						{page && (
							<button
								type="button"
								onClick={() => {
									setPending(null);
									openPage(null);
								}}
								aria-label={t("Back from {page}", { page: page.title })}
								className="flex max-w-40 shrink-0 items-center gap-1 rounded-full bg-neutral-100 py-1 pe-3 ps-2 text-xs font-medium text-neutral-700 hover:bg-neutral-200 focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-500"
							>
								<ChevronLeft className="h-3.5 w-3.5 shrink-0 rtl:-scale-x-100" aria-hidden="true" />
								<span className="truncate">{page.title}</span>
							</button>
						)}
						<input
							ref={inputRef}
							type="text"
							role="combobox"
							aria-label="Search commands"
							aria-expanded="true"
							aria-controls={listboxId}
							aria-autocomplete="list"
							aria-activedescendant={!pending && activeIndex >= 0 ? optionId(listboxId, activeIndex) : undefined}
							autoComplete="off"
							spellCheck={false}
							value={query}
							disabled={pending !== null}
							onChange={(event) => {
								// A new query starts from the first row again.
								setQuery(event.target.value);
								setActive(0);
							}}
							placeholder={page ? page.title : PALETTE_PLACEHOLDER}
							className="w-full bg-transparent text-[15px] text-neutral-900 placeholder-neutral-400 focus:outline-none disabled:cursor-not-allowed disabled:opacity-50"
						/>
						{remote.loading && (
							<Loader2 className="h-4 w-4 shrink-0 animate-spin text-neutral-400" aria-hidden="true" />
						)}
						<button
							type="button"
							aria-label={query ? "Clear search" : "Close"}
							onClick={() => {
								if (query) {
									setQuery("");
									inputRef.current?.focus();
								} else onClose();
							}}
							className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full text-neutral-500 hover:bg-neutral-100 hover:text-neutral-800 focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-500"
						>
							<X className="h-4 w-4" aria-hidden="true" />
						</button>
					</div>
					<div className="ui-palette-panel flex min-h-0 flex-1 flex-col overflow-hidden bg-white md:flex-initial md:rounded-2xl md:border md:border-neutral-200 md:shadow-2xl">
						<div className="flex min-h-0 flex-1 flex-col md:flex-row">
							<PaletteSidebar
								categories={categories}
								counts={counts}
								active={shownCategory}
								panelId={listboxId}
								onSelect={chooseCategory}
							/>
							{pending ? (
								<div className="min-h-0 flex-1 overflow-y-auto">
									<CommandParamForm
										item={pending}
										values={values}
										error={paramError}
										onChange={(name, value) => setValues((previous) => ({ ...previous, [name]: value }))}
									/>
								</div>
							) : (
								<PaletteResults
									groups={groups}
									listboxId={listboxId}
									activeIndex={activeIndex}
									query={query.trim()}
									category={shownCategory}
									loading={remote.loading}
									onActivate={setActive}
									onSelect={select}
								/>
							)}
						</div>
						<PaletteFooter />
					</div>
				</DialogPrimitive.Content>
			</DialogPrimitive.Portal>
		</DialogPrimitive.Root>
	);
}

export function CommandPalette({ isOpen, ...props }: CommandPaletteProps) {
	if (!isOpen) return null;
	return <CommandPaletteDialog {...props} />;
}
