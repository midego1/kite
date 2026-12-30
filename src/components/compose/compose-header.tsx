"use client";

import * as DropdownMenu from "@radix-ui/react-dropdown-menu";
import {
	ChevronUp,
	Ellipsis,
	Forward,
	Maximize2,
	Minimize2,
	Minus,
	Reply,
	SquareArrowOutUpRight,
	X,
} from "lucide-react";
import type { ReactNode } from "react";
import { Tooltip } from "@/components/ui/tooltip";
import { cn } from "@/lib/utils";
import type { ComposeThreading } from "./types";
import { useT } from "@/lib/i18n/use-t";
import { t } from "@/lib/i18n/translator";

/** The composer's title: what it is writing, or that its draft is loading or saved. */
export function composeTitle({
	minimized = false,
	loadingDraft,
	loadFailed,
	unsaved,
	threading,
	subject,
	draftId,
}: {
	loadingDraft: boolean;
	loadFailed: boolean;
	/** The bar of a minimized composer has room for two short words. */
	minimized?: boolean;
	/** The last save failed. It goes before what is being written, since a minimized composer shows nothing else. */
	unsaved: boolean;
	threading: ComposeThreading | null;
	subject: string;
	draftId: string | null;
}) {
	if (loadFailed) return t("Failed to load draft");
	if (loadingDraft) return t("Loading draft");
	if (unsaved) return minimized ? t("Not saved") : t("Could not save the draft");
	if (threading?.inReplyTo) return t("Reply");
	if (/^fwd?:/i.test(subject)) return t("Forward");
	return draftId ? t("Draft saved") : t("New Message");
}

type ComposeHeaderProps = {
	mode: "page" | "popup" | "inline";
	title: string;
	icon: "reply" | "forward" | null;
	minimized: boolean;
	modalMode: boolean;
	onToggleMinimized: () => void;
	onToggleModal: () => void;
	onPopOut: () => void;
	onClose?: () => void;
};

/** The window choices that are not worth a button of their own, behind a ⋯. */
function WindowMenu({ className, children }: { className: string; children: ReactNode }) {
	const t = useT();
	return (
		<DropdownMenu.Root>
			<Tooltip label={t("Window options")}>
				<DropdownMenu.Trigger type="button" aria-label={t("Window options")} className={className}>
					<Ellipsis className="h-4 w-4" />
				</DropdownMenu.Trigger>
			</Tooltip>
			<DropdownMenu.Portal>
				<DropdownMenu.Content
					align="end"
					sideOffset={6}
					className="z-[60] min-w-48 rounded-lg border border-neutral-200 bg-white p-1 text-sm font-normal text-neutral-900 shadow-lg"
				>
					{children}
				</DropdownMenu.Content>
			</DropdownMenu.Portal>
		</DropdownMenu.Root>
	);
}

const MENU_ITEM =
	"flex cursor-pointer items-center gap-2 rounded-md px-3 py-2 outline-none hover:bg-neutral-100 focus:bg-neutral-100";

/** Close, and Pop out in the ⋯, for the reply docked in the reader; Zero's composer header is light, not a dark bar. */
function InlineControls({ onPopOut, onClose }: Pick<ComposeHeaderProps, "onPopOut" | "onClose">) {
	const t = useT();
	const button = "rounded-md p-1.5 hover:bg-neutral-100 hover:text-neutral-900";
	return (
		<div className="flex shrink-0 items-center gap-1">
			<WindowMenu className={button}>
				<DropdownMenu.Item onSelect={onPopOut} className={MENU_ITEM}>
					<SquareArrowOutUpRight className="h-4 w-4" aria-hidden="true" />
					{t("Pop out composer")}
				</DropdownMenu.Item>
			</WindowMenu>
			<Tooltip label={t("Close (Esc); the draft is kept")}>
				<button type="button" onClick={onClose} aria-label={t("Close composer")} className={button}>
					<X className="h-4 w-4" />
				</button>
			</Tooltip>
		</div>
	);
}

function PopupControls({
	minimized,
	modalMode,
	onToggleMinimized,
	onToggleModal,
	onClose,
}: Pick<ComposeHeaderProps, "minimized" | "modalMode" | "onToggleMinimized" | "onToggleModal" | "onClose">) {
	const t = useT();
	const minimizeLabel = minimized ? t("Restore composer") : t("Minimize composer");
	const button = "rounded p-1 hover:bg-neutral-700 dark:hover:bg-neutral-200 hover:text-white";
	return (
		<div className="flex shrink-0 items-center gap-3 text-neutral-300 dark:text-neutral-600">
			<button
				type="button"
				onClick={onToggleMinimized}
				aria-label={minimizeLabel}
				title={minimizeLabel}
				className={button}
			>
				{minimized ? <ChevronUp className="h-4 w-4" /> : <Minus className="h-4 w-4" />}
			</button>
			<WindowMenu className={button}>
				<DropdownMenu.Item onSelect={onToggleModal} className={MENU_ITEM}>
					{modalMode ? (
						<Minimize2 className="h-4 w-4" aria-hidden="true" />
					) : (
						<Maximize2 className="h-4 w-4" aria-hidden="true" />
					)}
					{modalMode ? t("Restore floating composer") : t("Open composer as modal")}
				</DropdownMenu.Item>
			</WindowMenu>
			<button type="button" onClick={onClose} aria-label={t("Close composer")} className={button}>
				<X className="h-4 w-4" />
			</button>
		</div>
	);
}

/** The composer's title bar: a dark bar on the floating window and the page, a light row when docked inline. */
export function ComposeHeader(props: ComposeHeaderProps) {
	const { mode, title, icon } = props;
	const inline = mode === "inline";
	return (
		<div
			data-compose-header=""
			className={cn(
				"flex h-9 shrink-0 items-center justify-between px-4 text-sm font-medium",
				inline ? "border-b border-neutral-100 text-neutral-500" : "bg-neutral-800 text-white dark:bg-neutral-100",
			)}
		>
			<span className={cn("flex min-w-0 items-center gap-2 truncate", !inline && "dark:text-neutral-900")}>
				{icon === "reply" && <Reply className="h-3.5 w-3.5 text-neutral-300 rtl:-scale-x-100" />}
				{icon === "forward" && <Forward className="h-3.5 w-3.5 text-neutral-300 rtl:-scale-x-100" />}
				{title}
			</span>
			{inline && <InlineControls onPopOut={props.onPopOut} onClose={props.onClose} />}
			{mode === "popup" && <PopupControls {...props} />}
		</div>
	);
}
