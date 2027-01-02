import type { AttachmentContent } from "./attachment-types";
import { loadMessageBodies } from "./bodies";
import { hasUnnamedFile, withoutNewUnansweredPictures } from "./inline-picture-utils";

/**
 * `html`, about to be saved to or sent from a stored draft, without the new references that no file answers, but only
 * while every file of the draft is named by some picture in it (or there is none). While a file is named by no picture,
 * a new reference Kite cannot match may be that file's, brought back by undo or by another tab, and losing a picture is
 * worse than keeping a reference without a file.
 */
export async function withoutNewBrokenPictures(
	env: CloudflareEnv,
	draft: { id: string; htmlBody: string | null; textBody: string | null },
	html: string | undefined,
	files: Pick<AttachmentContent, "contentId" | "filename">[],
): Promise<string | undefined> {
	// Nothing to drop, whatever the stored draft holds: it is not read.
	if (!html || hasUnnamedFile(html, files) || withoutNewUnansweredPictures(html, null, files) === html) return html;
	// An imported draft keeps a large body in the Mail store; a body that cannot be read now must not count as empty.
	const [stored] = await loadMessageBodies(env, [draft], { strict: true });
	return withoutNewUnansweredPictures(html, stored.htmlBody, files);
}
