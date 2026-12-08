"use client";

import type { ComponentProps, RefObject } from "react";
import { Paperclip, Trash2 } from "lucide-react";
import { useGlassInbox } from "@/components/glass/use-glass-inbox";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Tooltip } from "@/components/ui/tooltip";
import { useT } from "@/lib/i18n/use-t";
import { ScheduleSendMenu } from "./schedule-send-menu";
import type { ScheduleSendMenuProps } from "./schedule-send-types";
import { attachFilesLabel } from "./compose-attachment-utils";
import type { ComposeAttachmentPolicy } from "./attachment-policy-types";
import { WriteWithKite } from "./write-with-kite";

type SendButtonsProps = Omit<ScheduleSendMenuProps, "disabled"> & {
	loading: boolean;
	disabled: boolean;
	/** The send opens a review or a preview first. */
	reviews: boolean;
};

/** Send, and the menu that schedules it. */
export function ComposeSendButtons({ loading, disabled, reviews, ...schedule }: SendButtonsProps) {
	const t = useT();
	return (
		<div data-compose-send="" className="flex items-center">
			<Button type="submit" size="sm" disabled={disabled} className="rounded-e-none px-4">
				{loading ? t("Preparing…") : schedule.value ? t("Schedule") : reviews ? t("Review send") : t("Send")}
			</Button>
			<ScheduleSendMenu disabled={disabled} {...schedule} />
		</div>
	);
}

type ToolbarEndProps = {
	inputRef: RefObject<HTMLInputElement | null>;
	buttonRef: RefObject<HTMLButtonElement | null>;
	policy: ComposeAttachmentPolicy;
	busy: boolean;
	deleting: boolean;
	kite: ComponentProps<typeof WriteWithKite>;
	onFiles: (files: FileList | null) => void;
	onDelete: () => void;
};

/** Attach files, Write with Kite and, at the far end, Delete draft. */
export function ComposeToolbarEnd({
	inputRef,
	buttonRef,
	policy,
	busy,
	deleting,
	kite,
	onFiles,
	onDelete,
}: ToolbarEndProps) {
	const t = useT();
	return (
		<>
			<Input ref={inputRef} type="file" multiple className="hidden" onChange={(event) => onFiles(event.target.files)} />
			<Tooltip label={attachFilesLabel(policy)}>
				<button
					ref={buttonRef}
					type="button"
					aria-label={t("Attach files")}
					onClick={() => inputRef.current?.click()}
					disabled={busy}
					className="rounded-md p-1.5 text-neutral-500 hover:bg-neutral-100 hover:text-neutral-900 disabled:pointer-events-none disabled:opacity-50"
				>
					<Paperclip className="h-4 w-4" />
				</button>
			</Tooltip>
			<WriteWithKite {...kite} />
			<span className="flex-1" />
			<Tooltip label={t("Delete draft")}>
				<button
					type="button"
					aria-label={t("Delete draft")}
					onClick={onDelete}
					disabled={busy || deleting}
					className="rounded-md p-1.5 text-neutral-500 hover:bg-red-50 hover:text-red-600 disabled:pointer-events-none disabled:opacity-50"
				>
					<Trash2 className="h-4 w-4" />
				</button>
			</Tooltip>
		</>
	);
}

/** The glass sheet's line under Send: how long a message can still be taken back. */
export function ComposeUndoHint({ seconds, scheduled }: { seconds: number; scheduled: boolean }) {
	const t = useT();
	const glass = useGlassInbox();
	if (!glass || scheduled || seconds <= 0) return null;
	return <p className="glass-compose-hint">{t("Sending can be undone for {seconds} seconds.", { seconds })}</p>;
}
