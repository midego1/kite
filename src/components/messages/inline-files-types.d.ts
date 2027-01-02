import type { MessageAttachment } from "@/app/(dashboard)/inbox/[messageId]/types";

export type InlineAttachmentRef = Pick<MessageAttachment, "id" | "contentId" | "type" | "filename" | "size">;

export type ListedAttachment = InlineAttachmentRef & Pick<MessageAttachment, "disposition">;

/** A file a body can name by `cid:`. `drawable` is whether an `<img>` can show it. */
export type InlineFile = { id: string; url: string; drawable: boolean };

export type InlineFiles = {
	/** The file a `cid:` URL names; undefined for any other URL. */
	find: (url: string) => InlineFile | undefined;
	/** Filled by the sanitizer with the ids of the files whose pictures the body shows. */
	shown: Set<string>;
};
