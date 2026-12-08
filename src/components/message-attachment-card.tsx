"use client";

import { AlertTriangle } from "lucide-react";
import { formatAttachmentSize } from "@/app/(dashboard)/inbox/[messageId]/utils";
import { assessAttachmentRisk } from "@/lib/email/attachment-risk";
import type { MessageAttachmentCardProps } from "./message-attachment-card-types";
import { getAttachmentVisual } from "./message-attachment-card-utils";
import { MessageAttachmentMenu, useHasAttachmentSlots } from "./message-attachment-menu";
import { useT } from "@/lib/i18n/use-t";

/** One attachment as Zero's chip: a coloured file-type icon, the name and the size; a click previews it. */
export function MessageAttachmentCard({ attachment, messageId, mailboxId, onPreview }: MessageAttachmentCardProps) {
	const t = useT();
	const visual = getAttachmentVisual(attachment);
	const Icon = visual.icon;
	const hasMenu = useHasAttachmentSlots();
	// From the name alone; the viewer asks the server, which also reads inside archives.
	const risk = assessAttachmentRisk(attachment);
	const flagged = risk.level !== "ok";
	// The tile colours carry a background for the old large tiles; the chip only wants the icon colour.
	const iconColor = visual.iconClassName
		.split(" ")
		.filter((name) => name.startsWith("text-"))
		.join(" ");

	return (
		<div className="relative inline-flex max-w-full">
			<button
				type="button"
				onClick={() => onPreview(attachment)}
				title={[attachment.filename, t(visual.label), ...(flagged ? [t("Flagged as risky")] : [])].join(" · ")}
				data-attachment-chip=""
				data-attachment-risk={flagged ? risk.level : undefined}
				className={`flex h-9 max-w-full items-center gap-2 rounded-lg bg-neutral-100 ps-2.5 text-start text-sm transition-colors hover:bg-neutral-200 ${hasMenu ? "pe-10" : "pe-3"}`}
			>
				{flagged ? (
					<AlertTriangle
						className={`h-4 w-4 shrink-0 ${risk.level === "danger" ? "text-red-600" : "text-amber-600"}`}
						aria-label={t("Flagged as risky")}
					/>
				) : (
					<Icon className={`h-4 w-4 shrink-0 ${iconColor}`} aria-hidden="true" />
				)}
				<span dir="auto" className="min-w-0 truncate text-neutral-900">
					{attachment.filename}
				</span>
				<span data-attachment-size="" className="shrink-0 text-neutral-500">
					{formatAttachmentSize(attachment.size)}
				</span>
			</button>
			{hasMenu && (
				<MessageAttachmentMenu
					messageId={messageId}
					mailboxId={mailboxId}
					attachmentId={attachment.id}
					filename={attachment.filename}
				/>
			)}
		</div>
	);
}
