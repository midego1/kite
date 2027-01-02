import type { AttachmentContent } from "./attachment-types";
import { CLOUD_ATTACHMENT_THRESHOLD_BYTES } from "./attachment-policy";
import { withLinkedPictures } from "./inline-picture-utils";
import { getOrCreateSharedAttachmentUrl } from "./shared-attachments";

const GENERAL_MESSAGE_LIMIT_BYTES = 5 * 1024 * 1024;
const MIME_SAFETY_MARGIN_BYTES = 256 * 1024;

function escapeHtml(value: string): string {
	return value.replace(
		/[&<>"']/g,
		(character) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[character] ?? character,
	);
}

/**
 * What Cloudflare sends: files that fit go along, the others become download links. `html` is the body to keep with the
 * sent mail and `sentHtml` the body to send, which differs only where a linked picture is shown from its link.
 */
export async function prepareCloudflareAttachments(
	env: CloudflareEnv,
	attachments: AttachmentContent[],
	message: { subject: string; html?: string; text?: string; headers: Record<string, string>; publicOrigin?: string },
): Promise<{ attachments: AttachmentContent[]; html?: string; sentHtml?: string; text?: string }> {
	const encoder = new TextEncoder();
	let estimatedSize =
		encoder.encode(message.subject + (message.html ?? "") + (message.text ?? "") + JSON.stringify(message.headers))
			.byteLength + 8192;
	const direct: AttachmentContent[] = [];
	const linked: { filename: string; size: number; url: string }[] = [];
	// Each picture in the text by its Content-ID: its link, or null while it travels with the mail.
	const pictures = new Map<string, string | null>();
	const contentId = (file: AttachmentContent) => file.contentId?.replace(/^<|>$/g, "");
	// Of files that share a Content-ID the first is the one the text shows, however it goes along.
	const shown = new Map<string, AttachmentContent>();
	for (const file of attachments.toReversed()) shown.set(contentId(file) ?? "", file);
	shown.delete("");
	// Pictures in the text first: they are the ones that lose their place when they become links.
	const inline = attachments.filter((attachment) => attachment.disposition === "inline");
	for (const attachment of [...inline, ...attachments.filter((other) => !inline.includes(other))]) {
		const size = attachment.content.byteLength;
		const name = contentId(attachment);
		const picture = name && shown.get(name) === attachment ? name : undefined;
		if (picture) pictures.set(picture, null);
		const encodedSize = Math.ceil(size / 3) * 4 + 2048;
		if (
			size <= CLOUD_ATTACHMENT_THRESHOLD_BYTES &&
			estimatedSize + encodedSize <= GENERAL_MESSAGE_LIMIT_BYTES - MIME_SAFETY_MARGIN_BYTES
		) {
			direct.push(attachment);
			estimatedSize += encodedSize;
			continue;
		}
		if (!attachment.storageId) throw new Error("Large attachment was not stored in R2");
		const url = await getOrCreateSharedAttachmentUrl(env, attachment.storageId, message.publicOrigin);
		linked.push({ filename: attachment.filename, size, url });
		if (picture) pictures.set(picture, url);
	}
	if (!linked.length) {
		if (estimatedSize > GENERAL_MESSAGE_LIMIT_BYTES - MIME_SAFETY_MARGIN_BYTES)
			throw new Error("Message exceeds Cloudflare's 5 MiB email size limit");
		return { attachments: direct, html: message.html, sentHtml: message.html, text: message.text };
	}
	const intro = "Files shared through Kite (download links expire after 30 days):";
	const textLinks = linked
		.map((file) => `${file.filename} (${(file.size / 1_000_000).toFixed(1)} MB): ${file.url}`)
		.join("\n");
	const htmlLinks = linked
		.map(
			(file) =>
				`<li>${escapeHtml(file.filename)} (${(file.size / 1_000_000).toFixed(1)} MB): <a href="${escapeHtml(file.url)}">Download file</a></li>`,
		)
		.join("");
	const text = [message.text?.trim(), intro, textLinks].filter(Boolean).join("\n\n");
	const html = `${message.html ?? ""}<div><p>${escapeHtml(intro)}</p><ul>${htmlLinks}</ul></div>`;
	const sentHtml = withLinkedPictures(html, pictures);
	// The addresses written into the text count as well, once for every place a picture is used.
	const growth = encoder.encode(sentHtml).byteLength - encoder.encode(html).byteLength;
	if (
		estimatedSize + growth + encoder.encode(textLinks + htmlLinks + intro + intro).byteLength + 4096 >
		GENERAL_MESSAGE_LIMIT_BYTES - MIME_SAFETY_MARGIN_BYTES
	) {
		throw new Error("Message exceeds Cloudflare's 5 MiB email size limit even with download links");
	}
	return { attachments: direct, html, sentHtml, text };
}
