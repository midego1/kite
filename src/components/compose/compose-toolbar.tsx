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
import { ComposeToolButton } from "./compose-tool-button";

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

type AttachButtonProps = {
	inputRef: RefObject<HTMLInputElement | null>;
	buttonRef: RefObject<HTMLButtonElement | null>;
	policy: ComposeAttachmentPolicy;
	busy: boolean;
	onFiles: (files: FileList | null) => void;
};

/** Attach files, with the file picker it opens. */
export function ComposeAttachButton({ inputRef, buttonRef, policy, busy, onFiles }: AttachButtonProps) {
	const t = useT();
	const glass = useGlassInbox();
	return (
		<>
			<Input ref={inputRef} type="file" multiple className="hidden" onChange={(event) => onFiles(event.target.files)} />
			<Tooltip label={attachFilesLabel(policy)}>
				<ComposeToolButton
					glass={glass}
					ref={buttonRef}
					label={t("Attach files")}
					onClick={() => inputRef.current?.click()}
					disabled={busy}
				>
					<Paperclip className="h-4 w-4" />
				</ComposeToolButton>
			</Tooltip>
		</>
	);
}

type ToolbarEndProps = {
	busy: boolean;
	deleting: boolean;
	kite: ComponentProps<typeof WriteWithKite>;
	onDelete: () => void;
};

/** Write with Kite and, at the far end, Delete draft. */
export function ComposeToolbarEnd({ busy, deleting, kite, onDelete }: ToolbarEndProps) {
	const t = useT();
	const glass = useGlassInbox();
	return (
		<>
			<WriteWithKite {...kite} />
			<span className="flex-1" />
			<Tooltip label={t("Delete draft")}>
				<ComposeToolButton
					glass={glass}
					data-compose-delete=""
					label={t("Delete draft")}
					onClick={onDelete}
					disabled={busy || deleting}
					classicClassName="hover:bg-red-50 hover:text-red-600"
				>
					<Trash2 className="h-4 w-4" />
				</ComposeToolButton>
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
