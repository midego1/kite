"use client";

import {
	Archive,
	Ban,
	Clock,
	FileCode2,
	FileDown,
	Folder,
	FolderInput,
	Forward,
	Languages,
	Mail,
	MailMinus,
	MailOpen,
	PenLine,
	Printer,
	Reply,
	ReplyAll,
	ShieldAlert,
	ShieldX,
	Sparkles,
	Star,
	StickyNote,
	Trash2,
	X,
	type LucideIcon,
} from "lucide-react";
import {
	formatSnoozePresetHint,
	getSnoozePresets,
	snoozeMessage,
} from "@/components/messages/message-list-row-actions-utils";
import { resolveNavIcon } from "@/components/modules/client-registry";
import { t } from "@/lib/i18n/translator";
import { getUserTimeZone } from "@/lib/time/utils";
import { listMessageCommands, listSelectionCommands } from "./context-command-utils";
import type { ContextCommandSpec, MessagePaletteSource, PaletteSources } from "./palette-context-types";
import type { PaletteRegistry } from "./palette-registry-utils";
import type { PaletteItem } from "./palette-types";

/** The page of the open message's "Move to" row. */
export const MESSAGE_MOVE_PAGE = "message:move";

type Category = "message" | "selection";
type Folders = readonly { id: string; name: string }[];

const ICONS: Record<string, LucideIcon> = {
	"edit-draft": PenLine,
	reply: Reply,
	"reply-all": ReplyAll,
	forward: Forward,
	archive: Archive,
	snooze: Clock,
	move: FolderInput,
	summarize: Sparkles,
	"summarize-message": Sparkles,
	translate: Languages,
	notes: StickyNote,
	print: Printer,
	pdf: FileDown,
	original: FileCode2,
	unsubscribe: MailMinus,
	block: Ban,
	spam: ShieldAlert,
	phishing: ShieldX,
	trash: Trash2,
	clear: X,
};

/**
 * One row. The English words stay searchable in a translated interface, and every action runs once the palette
 * has closed, so a confirmation, the composer or a dialog it opens keeps the focus.
 */
function row(category: Category, spec: ContextCommandSpec, extra: Partial<PaletteItem>): PaletteItem {
	return {
		id: `${category}:${spec.id}`,
		category,
		type: "ACTION",
		title: spec.title ? t(spec.title) : (spec.text ?? ""),
		keywords: spec.title ? [spec.title] : spec.keywords,
		icon: ICONS[spec.id],
		shortcut: spec.shortcut,
		afterClose: true,
		perform: () => {},
		...extra,
	};
}

function option(category: Category, id: string, title: string, extra: Partial<PaletteItem>): PaletteItem {
	return row(category, { id, text: title }, extra);
}

function folderOptions(category: Category, folders: Folders, move: (folderId: string) => void): PaletteItem[] {
	return folders.map((folder) =>
		option(category, `folder:${folder.id}`, folder.name, {
			subtitle: t("Folders"),
			icon: Folder,
			perform: () => move(folder.id),
		}),
	);
}

/** The reader's snooze choices: its presets and a date of one's own. */
function snoozeOptions(messageId: string): PaletteItem[] {
	const presets = getSnoozePresets();
	const snooze = async (value: string) => {
		try {
			await snoozeMessage(messageId, value);
		} catch (error) {
			return error instanceof Error ? error.message : t("Unable to snooze message");
		}
	};
	const label = t("Pick date & time ({timeZone})", { timeZone: getUserTimeZone() });
	return [
		...presets.map((preset) =>
			option("message", `snooze:${preset.value}`, preset.label, {
				subtitle: formatSnoozePresetHint(preset.value),
				icon: Clock,
				perform: () => snooze(preset.value),
			}),
		),
		option("message", "snooze:custom", label, {
			icon: Clock,
			params: [
				{
					name: "until",
					label,
					required: true,
					inputType: "datetime-local",
					initialValue: presets[0].value,
				},
			],
			perform: (values) => snooze(String(values?.until ?? "")),
		}),
	];
}

/** What each command of the open message does, in the reader's own handlers. */
function messageRow(
	registry: PaletteRegistry,
	source: MessagePaletteSource,
	folders: Folders,
	spec: ContextCommandSpec,
) {
	// Read again when it runs: the reader may have drawn since the row was made.
	const live = () => registry.all("message")[0];
	const run: Record<string, () => void> = {
		"edit-draft": () => live()?.editDraft(),
		reply: () => live()?.reply("reply"),
		"reply-all": () => live()?.reply("replyAll"),
		forward: () => live()?.forward(),
		archive: () => live()?.run("archive"),
		mark: () => live()?.run(live()?.read ? "unread" : "read"),
		star: () =>
			registry
				.all("star")
				.find((star) => star.messageId === source.messageId)
				?.toggle(),
		summarize: () => registry.all("summary")[0]?.summarize?.(),
		"summarize-message": () => live()?.summarizeMessage(),
		translate: () => live()?.translate(),
		notes: () => registry.all("notes")[0]?.open(),
		print: () => live()?.print(),
		pdf: () => live()?.downloadPdf(),
		original: () => live()?.showOriginal(),
		unsubscribe: () => live()?.unsubscribe(),
		block: () => live()?.block(),
		spam: () => live()?.run("spam"),
		phishing: () => live()?.reportPhishing(),
		trash: () => live()?.trash(),
	};
	if (spec.id === "snooze") return row("message", spec, { children: snoozeOptions(source.messageId) });
	if (spec.id === "move")
		return row("message", spec, {
			children: [
				...source.moveActions.map((item) =>
					option("message", `move:${item.action}`, item.label, {
						icon: item.icon,
						perform: () => live()?.run(item.action),
					}),
				),
				...folderOptions("message", folders, (folderId) => live()?.run("folder", folderId)),
			],
		});
	const slot = source.moduleSlots.find((entry) => `slot:${entry.id}` === spec.id);
	if (slot)
		return row("message", spec, {
			icon: resolveNavIcon(slot.icon ?? ""),
			perform: () => live()?.openModuleSlot(slot.id),
		});
	const icons: Record<string, LucideIcon> = { mark: source.read ? Mail : MailOpen, star: Star };
	return row("message", spec, { icon: icons[spec.id] ?? ICONS[spec.id], perform: run[spec.id] });
}

const printShortcut = () => (/Mac|iPhone|iPad/.test(navigator.platform) ? "⌘ P" : "Ctrl P");

/** The rows for the open message; none while no message is open. */
export function messageContextItems(registry: PaletteRegistry, folders: Folders): PaletteItem[] {
	const source = registry.all("message")[0];
	if (!source) return [];
	const star = registry.all("star").find((entry) => entry.messageId === source.messageId);
	const summary: PaletteSources["summary"] | undefined = registry.all("summary")[0];
	const notes = registry.all("notes")[0];
	return listMessageCommands(source, {
		starred: star?.starred ?? null,
		summary: summary ? { scope: summary.scope, available: !!summary.summarize } : null,
		notes: notes ? { count: notes.count } : null,
		printShortcut: printShortcut(),
	}).map((spec) => messageRow(registry, source, folders, spec));
}

/** The rows for the checked messages of the list; none while nothing is checked. */
export function selectionContextItems(registry: PaletteRegistry): PaletteItem[] {
	const selection = registry.all("selection")[0];
	if (!selection) return [];
	const live = () => registry.all("selection")[0];
	const subtitle = t("{count} selected", { count: selection.count });
	return listSelectionCommands(selection).map((spec) => {
		if (spec.id === "move")
			return row("selection", spec, {
				subtitle,
				children: [
					...selection.moveTargets.map((target) =>
						option("selection", `move:${target.value}`, target.label, {
							icon: target.icon,
							perform: () => live()?.run(target.value),
						}),
					),
					...folderOptions("selection", selection.folders, (folderId) => live()?.run("folder", folderId)),
				],
			});
		if (spec.id === "phishing") return row("selection", spec, { subtitle, perform: () => live()?.run("phishing") });
		if (spec.id === "clear") return row("selection", spec, { subtitle, perform: () => live()?.clear() });
		const action = selection.actions.find((item) => item.id === spec.id);
		return row("selection", spec, {
			subtitle,
			icon: action?.icon,
			perform: () => {
				const current = live()?.actions.find((item) => item.id === spec.id);
				if (current && !current.disabled) live()?.run(current.action);
			},
		});
	});
}
