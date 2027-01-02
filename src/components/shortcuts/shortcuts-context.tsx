"use client";

import React, { createContext, useCallback, useContext, useState, useMemo } from "react";
import { useRouter } from "next/navigation";
import toast from "react-hot-toast";
import { ChangelogDialog } from "@/components/changelog-dialog";
import { useCompose } from "@/components/compose/compose-context";
import { BUILD_TIME } from "@/lib/build-version";
import { formatBuildTime } from "@/lib/build-version-utils";
import { useModules } from "@/components/modules/modules-context";
import type { CommandHandler, CommandParamValues, CoreShortcutChrome, UiCommand } from "@/lib/modules/module-types";
import type { ShortcutDefinition, CommandItem } from "./types";
import { COMMAND_ICONS } from "./command-icons";
import { useCommandHandlerRegistry } from "./command-handlers";
import { focusSearchField } from "./focus-search-field";
import { LazyCommandPalette } from "./command-palette-lazy";
import { commandParamFields, listCommands, listShortcutBindings, runCommand } from "./command-palette-utils";
import { PaletteRegistryContext } from "./palette-registry";
import { createPaletteRegistry } from "./palette-registry-utils";
import { useHotkeys } from "./use-hotkeys";
import { ShortcutsHelpDialog } from "./shortcuts-help-dialog";
import { useShortcutsEnabled } from "./use-shortcuts-enabled";
import { withMailKeyHints } from "./mail-key-hints-utils";
import { useGlass } from "@/components/glass/use-glass-inbox";
import { useInterfaceDirection } from "@/components/interface-direction-provider";

interface ShortcutsContextValue {
	/** Whether the keys work now: never without a session answer. */
	shortcutsEnabled: boolean;
	/** Whether the user switched them off: what a page shows instead of the keys follows this, not a missing session. */
	shortcutsTurnedOff: boolean;
	/** Whether a session answer names the setting: without one there is nothing to show or change. */
	shortcutsKnown: boolean;
	shortcutsPreferenceError: string | null;
	setShortcutsEnabled: (enabled: boolean) => Promise<void>;
	/** Opens the command palette; the one way in for buttons. It works with keyboard shortcuts turned off too. */
	openCommandPalette: () => void;
	closeCommandPalette: () => void;
	openHelpModal: () => void;
	closeHelpModal: () => void;
	registerShortcut: (shortcut: ShortcutDefinition) => void;
	registerCommand: (command: CommandItem) => void;
	/** Offers a handler for a client command until the returned function is called. */
	registerCommandHandler: (commandId: string, handler: CommandHandler) => () => void;
	shortcuts: ShortcutDefinition[];
	commands: CommandItem[];
}

const ShortcutsContext = createContext<ShortcutsContextValue | null>(null);

export function useShortcuts() {
	const ctx = useContext(ShortcutsContext);
	if (!ctx) {
		throw new Error("useShortcuts must be used within a ShortcutsProvider");
	}
	return ctx;
}

export function ShortcutsProvider({
	children,
	extraShortcuts = [],
	extraCommands = [],
}: {
	children: React.ReactNode;
	extraShortcuts?: ShortcutDefinition[];
	extraCommands?: CommandItem[];
}) {
	const router = useRouter();
	const { openComposer } = useCompose();
	const { modules } = useModules();
	const {
		enabled: shortcutsEnabled,
		turnedOff: shortcutsTurnedOff,
		known: shortcutsKnown,
		error: shortcutsPreferenceError,
		setEnabled: setShortcutsEnabled,
	} = useShortcutsEnabled();

	const [isCommandPaletteOpen, setIsCommandPaletteOpen] = useState(false);
	const [isHelpModalOpen, setIsHelpModalOpen] = useState(false);
	const [customShortcuts, setCustomShortcuts] = useState<ShortcutDefinition[]>(extraShortcuts);
	const [customCommands, setCustomCommands] = useState<CommandItem[]>(extraCommands);
	// What the mounted views offer the palette (the open message, the selection); read when it opens.
	const [paletteRegistry] = useState(createPaletteRegistry);
	const [isChangelogOpen, setIsChangelogOpen] = useState(false);

	// Not tied to the keyboard setting: a button may open the palette where the keys are off or there are none.
	const openCommandPalette = () => setIsCommandPaletteOpen(true);
	const closeCommandPalette = () => setIsCommandPaletteOpen(false);
	const openHelpModal = () => {
		if (shortcutsEnabled) setIsHelpModalOpen(true);
	};
	const closeHelpModal = () => setIsHelpModalOpen(false);

	const registerShortcut = (shortcut: ShortcutDefinition) => {
		setCustomShortcuts((prev) => {
			const idx = prev.findIndex((s) => s.key === shortcut.key);
			if (idx >= 0) {
				const next = [...prev];
				next[idx] = shortcut;
				return next;
			}
			return [...prev, shortcut];
		});
	};

	const registerCommand = (command: CommandItem) => {
		setCustomCommands((prev) => {
			const idx = prev.findIndex((c) => c.id === command.id);
			if (idx >= 0) {
				const next = [...prev];
				next[idx] = command;
				return next;
			}
			return [...prev, command];
		});
	};

	const { handlers: clientHandlers, register: registerCommandHandler } = useCommandHandlerRegistry(
		modules,
		isCommandPaletteOpen,
	);
	const coreHandlers = useMemo<Record<string, CommandHandler>>(
		() => ({ compose: () => openComposer(), "show-help": () => setIsHelpModalOpen(true) }),
		[openComposer],
	);
	const handlers = useMemo(() => ({ ...clientHandlers, ...coreHandlers }), [clientHandlers, coreHandlers]);

	// What the palette and the key bindings may offer: core's commands and those of the modules that
	// are on, so a disabled module's commands and shortcuts are absent whichever layout mounts this.
	const commands = useMemo(
		() => listCommands({ enabled: modules, handlers: Object.keys(handlers) }),
		[modules, handlers],
	);

	const perform = useCallback(
		async (command: UiCommand, values?: CommandParamValues) => {
			const result = await runCommand(command, { navigate: (href) => router.push(href), handlers }, values);
			return result.ok ? undefined : result.error;
		},
		[router, handlers],
	);

	const baseShortcuts = useMemo<ShortcutDefinition[]>(() => {
		const chrome: Record<CoreShortcutChrome, () => void> = {
			togglePalette: () => setIsCommandPaletteOpen((prev) => !prev),
			toggleHelp: () => setIsHelpModalOpen((prev) => !prev),
			focusSearch: focusSearchField,
			dismiss: () => {
				setIsCommandPaletteOpen(false);
				setIsHelpModalOpen(false);
			},
		};
		const bound = listShortcutBindings(commands).map((binding): ShortcutDefinition => {
			const command = commands.find((item) => item.id === binding.commandId);
			return {
				key: binding.key,
				label: binding.label,
				category: binding.category,
				modifiers: binding.modifiers,
				action: () => {
					if (binding.chrome) chrome[binding.chrome]();
					else if (command) void perform(command).then((message) => message && toast.error(message));
				},
			};
		});
		return [...bound, ...customShortcuts];
	}, [commands, perform, customShortcuts]);

	useHotkeys(baseShortcuts, { enabled: shortcutsEnabled });
	const glass = useGlass();
	const rtl = useInterfaceDirection() === "rtl";
	const helpShortcuts = useMemo(() => withMailKeyHints(baseShortcuts, glass, rtl), [baseShortcuts, glass, rtl]);

	const allCommands = useMemo<CommandItem[]>(() => {
		const items = commands.map((command): CommandItem => {
			const fields = commandParamFields(command);
			return {
				id: command.id,
				title: command.label,
				subtitle: command.description,
				category: command.group,
				moduleId: command.moduleId,
				effect: command.effect,
				href: command.target.type === "route" ? command.target.href : undefined,
				icon: COMMAND_ICONS[command.id],
				shortcut: command.shortcut,
				keywords: command.keywords,
				params: fields.length ? fields : undefined,
				perform: (values) => perform(command, values),
			};
		});
		return [...items, ...customCommands];
	}, [commands, perform, customCommands]);

	const showChangelog = useCallback(() => setIsChangelogOpen(true), []);

	return (
		<ShortcutsContext.Provider
			value={{
				shortcutsEnabled,
				shortcutsTurnedOff,
				shortcutsKnown,
				shortcutsPreferenceError,
				setShortcutsEnabled,
				openCommandPalette,
				closeCommandPalette,
				openHelpModal,
				closeHelpModal,
				registerShortcut,
				registerCommand,
				registerCommandHandler,
				shortcuts: baseShortcuts,
				commands: allCommands,
			}}
		>
			<PaletteRegistryContext.Provider value={paletteRegistry}>
				{children}
				{isCommandPaletteOpen && (
					<LazyCommandPalette
						isOpen
						onClose={closeCommandPalette}
						commands={allCommands}
						onShowChangelog={showChangelog}
					/>
				)}
				{shortcutsEnabled && (
					<ShortcutsHelpDialog
						isOpen={isHelpModalOpen}
						onClose={closeHelpModal}
						shortcuts={helpShortcuts}
						glass={glass}
					/>
				)}
				{isChangelogOpen && (
					<ChangelogDialog open onOpenChange={setIsChangelogOpen} updatedLabel={formatBuildTime(BUILD_TIME)} />
				)}
			</PaletteRegistryContext.Provider>
		</ShortcutsContext.Provider>
	);
}
