import { messageShortcuts } from "@/components/message-actions/message-shortcuts";
import { readerNavigationShortcuts } from "@/components/messages/message-detail-navigation-utils";
import { glassListShortcuts, laneShortcuts, listShortcuts } from "@/components/messages/message-list-keyboard-utils";
import type { ShortcutDefinition, ShortcutHint } from "./types";

const noop = () => undefined;

function hint({ key, label, category, modifiers }: ShortcutDefinition): ShortcutHint {
	return { key, label, category, modifiers };
}

/** The physical key a mirrored interface binds for a logical Left or Right (`logicalArrowKey` the other way). */
function mirrored(key: string): string {
	if (key === "ArrowLeft") return "ArrowRight";
	if (key === "ArrowRight") return "ArrowLeft";
	return key;
}

/**
 * The mail keys, read from the bindings the message list (`use-message-list-keyboard.ts`) and the reader
 * (`message-shortcuts.ts`, `message-detail-navigation.tsx`) make while they are on screen.
 */
function mailKeyHints(glass: boolean, rtl: boolean): ShortcutHint[] {
	const bindings = [
		...listShortcuts({
			next: noop,
			previous: noop,
			open: noop,
			select: noop,
			extendNext: noop,
			extendPrevious: noop,
			archive: noop,
			trash: noop,
		}),
		...(glass
			? [
					...glassListShortcuts({ star: noop, read: noop, unread: noop, view: noop }),
					// The lanes bind logical keys, so a mirrored interface shows the arrow pointing that way.
					...laneShortcuts({ previousLane: noop, nextLane: noop }).map((binding) =>
						rtl ? { ...binding, key: mirrored(binding.key) } : binding,
					),
				]
			: []),
		...readerNavigationShortcuts(noop),
		...messageShortcuts({
			status: "received",
			direction: "inbound",
			runAction: noop,
			handleReply: noop,
			forward: noop,
			canReplyAll: true,
			back: noop,
			close: glass ? noop : undefined,
			print: noop,
		}),
	];
	const seen = new Set<string>();
	return bindings.map(hint).filter((item) => {
		const id = `${item.key}\u0000${item.label}`;
		if (seen.has(id)) return false;
		seen.add(id);
		return true;
	});
}

/**
 * The provider's bindings followed by the mail keys (with the glass list's own while it is on screen), without a key
 * and label the provider already lists. `rtl` mirrors the lane keys as a mirrored interface binds them.
 */
export function withMailKeyHints(bindings: ShortcutHint[], glass = false, rtl = false): ShortcutHint[] {
	const listed = new Set(bindings.map((binding) => `${binding.key.toLowerCase()}\u0000${binding.label}`));
	return [...bindings, ...mailKeyHints(glass, rtl).filter((item) => !listed.has(`${item.key}\u0000${item.label}`))];
}
