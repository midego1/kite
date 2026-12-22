/**
 * The reader toolbar's overflowable actions in priority order (index 0 stays longest). Delete and More actions are
 * fixed and never move; a draft has no Reply, and Snooze only exists where the message can be snoozed.
 */
export function readerInlineActionIds(options: { snoozable: boolean; draft?: boolean }) {
	const ids = options.draft ? ["archive"] : ["reply", "archive"];
	if (options.snoozable) ids.push("snooze");
	return ids;
}

/** The actions last measured to fit, per measure key: the next message's toolbar starts from them. */
const lastVisibleActions = new Map<string, readonly string[]>();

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

export function sameActions(a: ReadonlySet<string>, b: ReadonlySet<string>): boolean {
	return a.size === b.size && [...b].every((id) => a.has(id));
}
