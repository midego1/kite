/**
 * The reader toolbar's overflowable actions in priority order (index 0 stays longest). Delete and More actions are
 * fixed and never move; a draft has no Reply, and Snooze only exists where the message can be snoozed.
 */
export function readerInlineActionIds(options: { snoozable: boolean; draft?: boolean }) {
	const ids = options.draft ? ["archive"] : ["reply", "archive"];
	if (options.snoozable) ids.push("snooze");
	return ids;
}
