"use client";

import clsx from "clsx";
import type { ReactNode } from "react";
import { OVERFLOW_FIXED_ATTR, OVERFLOW_ID_ATTR, TOOL_ATTR } from "./use-reader-toolbar-overflow";

export const MORE_ITEM_CLASS =
	"flex w-full items-center gap-2 rounded-lg px-3 py-2 text-start text-sm text-neutral-700 hover:bg-neutral-100 pointer-coarse:py-3 disabled:cursor-not-allowed disabled:text-neutral-400 disabled:hover:bg-transparent";

/**
 * One action of the reader toolbar's row. An action that has overflowed stays rendered, but invisible and out of
 * flow, so its natural width can still be measured; `fixed` marks what never moves (More actions, Delete). `wordless`
 * shows a glass tool as its icon alone (`glass-reader.css`).
 */
export function ToolbarSlot({
	id,
	visible = true,
	fixed,
	wordless,
	children,
}: {
	id?: string;
	visible?: boolean;
	fixed?: boolean;
	wordless?: boolean;
	children: ReactNode;
}) {
	const marker = fixed ? { [OVERFLOW_FIXED_ATTR]: "" } : { [OVERFLOW_ID_ATTR]: id };
	return (
		<span
			{...marker}
			{...{ [TOOL_ATTR]: id }}
			data-wordless={wordless || undefined}
			className={clsx("inline-flex shrink-0", !visible && "pointer-events-none invisible absolute")}
		>
			{children}
		</span>
	);
}
