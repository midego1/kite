import type { InlineFiles } from "@/components/messages/inline-files-types";
import type { ComposeStoredAttachment } from "./types";

/** The draft's own files as the pictures its text can name. */
export type ComposerPictures = Pick<InlineFiles, "find"> & {
	/** The `cid:` reference for the address one of these files is shown from; undefined for any other address. */
	referenceFor: (src: string) => string | undefined;
};

export type ComposerPictureFile = Pick<ComposeStoredAttachment, "id" | "filename" | "size" | "type" | "contentId">;

/** What the editor needs to show the pictures in its text. */
export type EditorPictures = {
	files: ComposerPictures | null;
	/** Content-IDs of files removed from the message: a picture that undo brings back is taken out again. */
	gone: ReadonlySet<string>;
	/** A picture of this file failed to load, or loaded after all. */
	onBroken: (fileId: string, broken: boolean) => void;
};
