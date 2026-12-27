import type { AttachmentContent } from "./attachment-types";
import { loadMessageBodies } from "./bodies";
import { withoutNewUnansweredPictures } from "./inline-picture-utils";

/** `html`, about to be saved to or sent from a stored draft, without the pictures that are new and would be broken. */
export async function withoutNewBrokenPictures(
	env: CloudflareEnv,
	draft: { id: string; htmlBody: string | null; textBody: string | null },
	html: string | undefined,
	files: Pick<AttachmentContent, "contentId">[],
): Promise<string | undefined> {
	// No text, or every picture has its file: nothing to compare with the stored draft.
	if (!html || withoutNewUnansweredPictures(html, null, files) === html) return html;
	// An imported draft keeps a large body in the Mail store; a body that cannot be read now must not count as empty.
	const [stored] = await loadMessageBodies(env, [draft], { strict: true });
	return withoutNewUnansweredPictures(html, stored.htmlBody, files);
}
