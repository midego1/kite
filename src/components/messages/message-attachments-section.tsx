"use client";

import type { MessageAttachment } from "@/app/(dashboard)/inbox/[messageId]/types";
import { DownloadAllAttachmentsButton } from "@/components/download-all-attachments-button";
import { useGlassInbox } from "@/components/glass/use-glass-inbox";
import { MessageAttachmentCard } from "@/components/message-attachment-card";
import { useT } from "@/lib/i18n/use-t";

/**
 * The open message's attachment chips under their heading, with "Download all" once there are two or more: beside the
 * heading in the classic reader, after the chips in the glass one, which reads its heading aloud only.
 */
export function MessageAttachmentsSection({
	attachments,
	messageId,
	mailboxId,
	onPreview,
}: {
	attachments: MessageAttachment[];
	messageId: string;
	mailboxId: string | null;
	onPreview: (attachment: MessageAttachment) => void;
}) {
	const t = useT();
	const glass = useGlassInbox();
	if (!attachments.length) return null;
	const downloadAll = attachments.length > 1 && <DownloadAllAttachmentsButton messageId={messageId} />;
	return (
		<section className="mt-6" data-attachments="">
			<div className="mb-2 flex items-center gap-3">
				<h2 className="text-sm text-neutral-500">{t("Attachments ({count})", { count: attachments.length })}</h2>
				{!glass && downloadAll}
			</div>
			<div className="flex flex-wrap gap-2">
				{attachments.map((attachment) => (
					<MessageAttachmentCard
						key={attachment.id}
						attachment={attachment}
						messageId={messageId}
						mailboxId={mailboxId}
						onPreview={onPreview}
					/>
				))}
				{glass && downloadAll}
			</div>
		</section>
	);
}
