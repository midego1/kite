/**
 * Pictures in the text of a message being written. A draft and the sent mail name such a picture by its Content-ID
 * (`cid:`), which a browser cannot load, so on screen the image points at the draft's own file and keeps the reference
 * in `data-kite-cid`. Everything that leaves the screen goes back to `cid:`.
 *
 * HTML is only ever parsed into a `<template>`, whose content loads nothing.
 */
import { isNotDrawn } from "@/app/(dashboard)/inbox/[messageId]/email-html-sanitizer-utils";
import { createInlineFiles } from "@/components/messages/inline-files-utils";
import { cidAddress, cidUrlIds } from "@/lib/email/cid-url-utils";
import type { ComposerPictureFile, ComposerPictures } from "./composer-picture-types";

const REFERENCE = "data-kite-cid";
const HAS_IMAGE = /<img\b/i;
/** A length of one pixel or less; zero is `isNotDrawn`'s. */
const PIXEL = /^\s*(?:0*\.\d+|0*1(?:\.0*)?)\s*(?:px)?\s*$/i;

/**
 * A `cid:` address built from a Content-ID alone: the scheme is written here and everything that is not plainly part
 * of an id is percent-encoded, so text read from the page never becomes an address as it stands.
 */
function cidReference(contentId: string): string {
	// A lone half of a surrogate pair has no encoding and would throw.
	const encoded = encodeURIComponent(contentId.replace(/\p{Surrogate}/gu, "\uFFFD"));
	// A `%XX` the id already holds stays as it is, so that the address finds the same file again.
	const plain = encoded.replace(/%25([0-9a-f]{2})|%(?:24|26|2B|2C|2F|3A|3B|3D|40)/gi, (match, held?: string) =>
		held ? `%${held}` : decodeURIComponent(match),
	);
	// The sanitizer drops an address with a bare apostrophe, which would take the picture out at the next opening.
	const address = `cid:${plain.replaceAll("'", "%27")}`;
	// A held `%XX` that is no text would stop what follows it from being decoded; then every `%` is spelled out.
	return cidUrlIds(address).includes(contentId) ? address : `cid:${encoded.replaceAll("'", "%27")}`;
}

/** Only the draft's own files, by ids Kite made: a reference is nothing but a key to look one of them up with. */
export function composerPictures(
	draftId: string | null,
	files: readonly ComposerPictureFile[],
): ComposerPictures | null {
	if (!draftId) return null;
	const named = files.filter((file) => file.contentId);
	if (!named.length) return null;
	const { find } = createInlineFiles(
		draftId,
		named.map((file) => ({ ...file, contentId: file.contentId ?? null })),
	);
	const references = new Map<string, string>();
	for (const file of named) {
		const id = (file.contentId ?? "").replace(/^<|>$/g, "");
		const found = find(`cid:${id}`);
		if (found?.id === file.id) references.set(found.url, cidReference(id));
	}
	return {
		find,
		// Matched by its end, since a browser that moves a picture may write the address in full.
		referenceFor: (src) => {
			for (const [url, reference] of references) if (src.endsWith(url)) return reference;
			return undefined;
		},
	};
}

function inertContent(document: Document, html: string): HTMLTemplateElement {
	const template = document.createElement("template");
	template.innerHTML = html;
	return template;
}

/** What an image holds as its `cid:` reference, whether it is showing its file or not. */
function referenceOf(image: Element): string | null {
	for (const kept of [image.getAttribute(REFERENCE), image.getAttribute("src")])
		if (kept !== null && cidUrlIds(kept).length) return kept;
	return null;
}

/**
 * The address an image is saved and sent with, when it stands for a `cid:` picture: the reference as it was written,
 * spelled as an address, so that it keeps naming what it named. Another spelling of the same file's id could name
 * another file, here or in the recipient's mail program. Text read from the page is never written as it stands; `null`
 * for a `cid:` that names nothing, which is then left out. Undefined keeps what is there.
 */
function savedReference(image: Element, pictures: ComposerPictures | null): string | null | undefined {
	const held = referenceOf(image);
	return held === null ? pictures?.referenceFor(image.getAttribute("src") ?? "") : cidAddress(held);
}

/** Points each referenced image at its file; one no drawable file answers gets an empty address, which loads nothing. */
export function showPictures(root: Element | DocumentFragment, pictures: ComposerPictures | null): void {
	for (const image of Array.from(root.querySelectorAll("img"))) {
		const reference = referenceOf(image);
		if (reference === null) continue;
		const file = pictures?.find(reference);
		const src = file?.drawable ? file.url : "";
		if (image.getAttribute(REFERENCE) !== reference) image.setAttribute(REFERENCE, reference);
		if (image.getAttribute("src") !== src) image.setAttribute("src", src);
	}
}

/** The way back: every image names its file by `cid:` again. For detached or inert content only. */
export function restorePictureReferences(root: Element | DocumentFragment, pictures: ComposerPictures | null): void {
	for (const image of Array.from(root.querySelectorAll("img"))) {
		const reference = savedReference(image, pictures);
		// The editor's own note never leaves the screen, whatever it holds.
		image.removeAttribute(REFERENCE);
		if (reference === null) image.removeAttribute("src");
		else if (reference) image.setAttribute("src", reference);
	}
}

/** What the editor holds, as it is saved and sent. */
export function editorPictureHtml(element: HTMLElement, pictures: ComposerPictures | null): string {
	if (!element.querySelector("img")) return element.innerHTML;
	const template = inertContent(element.ownerDocument, element.innerHTML);
	restorePictureReferences(template.content, pictures);
	return template.innerHTML;
}

/** Saved HTML as it is put on screen: in the editor, the folded quote and the preview. */
export function displayedPictureHtml(html: string, pictures: ComposerPictures | null): string {
	if (!HAS_IMAGE.test(html)) return html;
	const template = inertContent(document, html);
	showPictures(template.content, pictures);
	return template.innerHTML;
}

/** A picture of a pixel is there but not seen, so its file is listed like a hidden one's. */
function isSpeck(image: Element): boolean {
	const { style } = image as HTMLElement;
	const sizes = [style.width || image.getAttribute("width"), style.height, style.maxWidth];
	return sizes.some((size) => PIXEL.test(size ?? ""));
}

/**
 * The files the text shows: named by an image that is drawn there and whose picture loads. Every other file of the
 * draft belongs in the attachment list, so nothing goes out unseen.
 */
export function picturesInText(
	html: string,
	pictures: ComposerPictures | null,
	broken: ReadonlySet<string>,
): Set<string> {
	const shown = new Set<string>();
	if (!pictures || !HAS_IMAGE.test(html)) return shown;
	const hidden = new Map<Element, boolean>();
	for (const image of Array.from(inertContent(document, html).content.querySelectorAll("img"))) {
		const file = pictures.find(image.getAttribute("src") ?? "");
		if (file?.drawable && !broken.has(file.id) && !isNotDrawn(image, hidden) && !isSpeck(image)) shown.add(file.id);
	}
	return shown;
}

/** The HTML without the images that show one of these files; the same string when it has none. */
export function withoutPicture(html: string, pictures: ComposerPictures | null, fileId: string): string {
	if (!pictures || !HAS_IMAGE.test(html)) return html;
	const template = inertContent(document, html);
	const images = Array.from(template.content.querySelectorAll("img")).filter(
		(image) => pictures.find(image.getAttribute("src") ?? "")?.id === fileId,
	);
	if (!images.length) return html;
	for (const image of images) image.remove();
	return template.innerHTML;
}

/** `removeGonePictures` for HTML that is not on screen. */
export function withoutGonePictures(
	html: string,
	pictures: ComposerPictures | null,
	gone: ReadonlySet<string>,
): string {
	if (!gone.size || !HAS_IMAGE.test(html)) return html;
	const template = inertContent(document, html);
	removeGonePictures(template.content, pictures, gone);
	return template.innerHTML;
}

/**
 * Takes out the images whose file was removed from the message, which undo can bring back to the editor. One that
 * another file answers stays.
 */
export function removeGonePictures(
	root: Element | DocumentFragment,
	pictures: ComposerPictures | null,
	gone: ReadonlySet<string>,
): void {
	if (!gone.size) return;
	for (const image of Array.from(root.querySelectorAll("img"))) {
		const reference = referenceOf(image);
		if (reference === null || pictures?.find(reference)) continue;
		if (cidUrlIds(reference).some((id) => gone.has(id.trim()))) image.remove();
	}
}
