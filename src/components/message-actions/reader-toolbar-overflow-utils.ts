/**
 * The reader toolbar's overflowable actions in priority order (index 0 stays longest). A phone's row holds Reply
 * and Report spam beside the fixed Delete and More actions; a wider row holds the rest, and Reply all and Snooze
 * only exist when the message can use them. Notes, where the conversation offers them, is the first to move.
 */
export function readerInlineActionIds(options: {
	isMobile: boolean;
	canReplyAll: boolean;
	snoozable: boolean;
	notes?: boolean;
	/** The glass reader's row, which keeps Reply, Archive and Snooze at every width. */
	glass?: boolean;
	draft?: boolean;
}) {
	const notes = options.notes ? ["notes"] : [];
	if (options.glass) return [...glassInlineActionIds(options), ...notes];
	if (options.isMobile) return ["reply", "spam", ...notes];
	const ids = options.canReplyAll ? ["replyAll", "archive"] : ["archive"];
	if (options.snoozable) ids.push("snooze");
	return [...ids, "move", "spam", "mark", ...notes];
}

function glassInlineActionIds(options: {
	isMobile: boolean;
	canReplyAll: boolean;
	snoozable: boolean;
	draft?: boolean;
}) {
	const ids = options.draft ? ["archive"] : ["reply", "archive"];
	if (options.snoozable) ids.push("snooze");
	ids.push("mark");
	// A phone's bar holds these alone; the rest are in "More actions" there.
	if (options.isMobile) return ids;
	if (options.canReplyAll) ids.push("replyAll");
	return [...ids, "move", "spam"];
}

/** The Notes button's name, part of the toolbar's measure key: the count changes its width. */
export function toolbarNotesLabel(notes?: { label: string }): string {
	return notes ? notes.label : "";
}
