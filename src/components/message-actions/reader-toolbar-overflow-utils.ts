import type { OverflowItem } from "@/components/messages/bulk-toolbar-overflow-utils";

/**
 * The reader toolbar's overflowable actions in priority order (index 0 stays longest). Delete and More actions are
 * fixed and never move; a draft has no Reply, and Snooze only exists where the message can be snoozed. Forward has a
 * button only on the wide glass row, and is the first to go back into the menu.
 */
export function readerInlineActionIds(options: { snoozable: boolean; draft?: boolean; forward?: boolean }) {
	const ids = options.draft ? ["archive"] : ["reply", "archive"];
	if (options.snoozable) ids.push("snooze");
	if (options.forward && !options.draft) ids.push("forward");
	return ids;
}

/** The glass row's tools in the order they lose their word: the plainest icons first, Reply last. */
const WORDS_DROPPED = ["snooze", "trash", "archive", "forward", "reply"];

/**
 * Which tools show their icon alone so that all of them fit: words go one by one before any tool moves into the menu.
 * `tools` are the widths with their word, `others` what else the row holds, gaps included.
 */
export function wordlessTools(room: number, others: number, iconWidth: number, tools: OverflowItem[]): Set<string> {
	const wordless = new Set<string>();
	let needed = tools.reduce((sum, tool) => sum + tool.width, others);
	for (const id of WORDS_DROPPED) {
		// Half a pixel of rounding is no reason to drop a word.
		if (needed <= room + 0.5) break;
		const tool = tools.find((item) => item.id === id);
		if (!tool) continue;
		wordless.add(id);
		needed -= tool.width - iconWidth;
	}
	return wordless;
}

/** The actions last measured to fit, per measure key: the next message's toolbar starts from them. */
const lastVisibleActions = new Map<string, readonly string[]>();
/** The tools that showed their icon alone then. */
const lastWordlessTools = new Map<string, ReadonlySet<string>>();

/**
 * What the toolbar shows before it has been measured: what fitted the last time with the same key (every message
 * opened draws a new toolbar, almost always in the same room), else every action.
 */
export function initialVisibleActions(measureKey: string, ids: readonly string[]): Set<string> {
	const last = lastVisibleActions.get(measureKey);
	return new Set(last ? ids.filter((id) => last.includes(id)) : ids);
}

/** Whether a toolbar with this key was measured before. */
export function hasVisibleActions(measureKey: string): boolean {
	return lastVisibleActions.has(measureKey);
}

export function rememberVisibleActions(measureKey: string, visible: ReadonlySet<string>): void {
	lastVisibleActions.set(measureKey, [...visible]);
}

export function initialWordlessTools(measureKey: string): ReadonlySet<string> {
	return lastWordlessTools.get(measureKey) ?? new Set();
}

export function rememberWordlessTools(measureKey: string, wordless: ReadonlySet<string>): void {
	lastWordlessTools.set(measureKey, wordless);
}

export function sameActions(a: ReadonlySet<string>, b: ReadonlySet<string>): boolean {
	return a.size === b.size && [...b].every((id) => a.has(id));
}
