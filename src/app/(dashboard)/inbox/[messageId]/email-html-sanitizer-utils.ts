import DOMPurify from "dompurify";
import type { Config, DOMPurify as Purifier, WindowLike } from "dompurify";
import {
	isNearBlackNeutral,
	isUnreadableOnDark,
	MIN_VISIBLE_ALPHA,
	parseCssColour,
	paintsBackground,
} from "@/components/messages/email-colour-utils";
import { cidAddress } from "@/lib/email/cid-url-utils";
import { linkifyTextNodes } from "@/lib/email/linkify-dom-utils";
import { rootDirection, withRootDirection } from "@/lib/email/root-direction-utils";
import { markLongWords } from "@/lib/email/word-wrap-utils";
import { remoteImageProxyUrl } from "@/lib/remote-images/proxy-url-utils";
import type { EmailColourFacts } from "@/components/messages/email-html-frame-types";
import type { EmailHtmlSanitizer, SanitizeEmailHtmlOptions } from "./email-html-sanitizer-types";

const ALLOWED_TAGS = [
	"a",
	"abbr",
	"address",
	"b",
	"blockquote",
	"br",
	"caption",
	"code",
	"col",
	"colgroup",
	"dd",
	"del",
	"div",
	"dl",
	"dt",
	"em",
	"figcaption",
	"figure",
	"h1",
	"h2",
	"h3",
	"h4",
	"h5",
	"h6",
	"hr",
	"i",
	"img",
	"ins",
	"kbd",
	"li",
	"ol",
	"p",
	"pre",
	"q",
	"s",
	"samp",
	"small",
	"span",
	"strike",
	"strong",
	"sub",
	"sup",
	"table",
	"tbody",
	"td",
	"tfoot",
	"th",
	"thead",
	"tr",
	"u",
	"ul",
];

// Elements outside the allowlist are unwrapped and keep their text, except these,
// whose content is either code, a control or meaningless without the element.
const DROP_CONTENT_TAGS = [
	"base",
	"button",
	"embed",
	"form",
	"iframe",
	"input",
	"link",
	"math",
	"meta",
	"object",
	"option",
	"script",
	"select",
	"style",
	"svg",
	"textarea",
];

const GLOBAL_ATTRIBUTES = new Set(["dir", "lang", "style", "title"]);
const TAG_ATTRIBUTES: Record<string, Set<string>> = {
	a: new Set(["href"]),
	blockquote: new Set(["cite"]),
	col: new Set(["span", "width"]),
	// The composer finds the signature block by these markers to swap it, and a quote that holds only the text.
	div: new Set(["data-kite-signature", "data-mailflare-signature", "data-kite-text-only", "data-kite-text-only-as"]),
	img: new Set(["alt", "height", "src", "width"]),
	li: new Set(["value"]),
	ol: new Set(["start", "type"]),
	table: new Set(["border", "cellpadding", "cellspacing", "width"]),
	td: new Set(["align", "colspan", "nowrap", "rowspan", "valign", "width"]),
	th: new Set(["align", "colspan", "nowrap", "rowspan", "scope", "valign", "width"]),
};
const ALLOWED_ATTRIBUTES = [
	...new Set([...GLOBAL_ATTRIBUTES, ...Object.values(TAG_ATTRIBUTES).flatMap((set) => [...set])]),
];

const ALLOWED_STYLE_PROPERTIES = new Set([
	"background-color",
	"border",
	"border-bottom",
	"border-color",
	"border-left",
	"border-radius",
	"border-right",
	"border-style",
	"border-top",
	"border-width",
	"color",
	"display",
	"font-family",
	"font-size",
	"font-style",
	"font-weight",
	"height",
	"letter-spacing",
	"line-height",
	"margin",
	"margin-bottom",
	"margin-left",
	"margin-right",
	"margin-top",
	"max-width",
	"min-width",
	"opacity",
	"padding",
	"padding-bottom",
	"padding-left",
	"padding-right",
	"padding-top",
	"text-align",
	"text-decoration",
	"text-indent",
	"text-transform",
	"vertical-align",
	"white-space",
	"width",
	"word-break",
	"word-wrap",
]);
// Browsers hand a parsed style over as longhands: `white-space: nowrap` arrives as `white-space-collapse` and
// `text-wrap-mode`, `border: 0` as each side's width, style and colour. These are the longhands of the shorthands
// allowed above (but not `border-image`, which `border` resets too); the kept declarations are serialized again, so
// the browser writes them back as shorthands wherever it can.
const ALLOWED_STYLE_LONGHANDS = new Set([
	...["top", "right", "bottom", "left"].flatMap((side) =>
		["width", "style", "color"].map((part) => `border-${side}-${part}`),
	),
	...["top-left", "top-right", "bottom-right", "bottom-left"].map((corner) => `border-${corner}-radius`),
	"overflow-wrap",
	"text-decoration-color",
	"text-decoration-line",
	"text-decoration-style",
	"text-decoration-thickness",
	"text-wrap",
	"text-wrap-mode",
	"white-space-collapse",
]);
const UNSAFE_STYLE_VALUE = /url\s*\(|expression\s*\(|javascript:|@import|behavior\s*:|-moz-binding/i;
// In the reader only a short table cell (an amount, a date) keeps its text on one line; anywhere else `nowrap` pushes
// the mail past a phone's width. Turning off breaking long words is not left to the sender either.
const SHORT_CELL_CHARS = 32;
const NO_WRAP_PROPERTIES = new Set(["text-wrap", "text-wrap-mode", "white-space"]);
const NO_WRAP_VALUE = /nowrap|^\s*pre\s*$/i;
const WRAP_WORD_PROPERTIES = new Set(["overflow-wrap", "word-wrap"]);
const BREAKS_LONG_WORDS = /^\s*(?:break-word|anywhere)\s*$/i;
/** Near-black text, marked for the frame; the frame's CSS reads it (email-html-frame-utils.ts). */
const NEUTRAL_TEXT_ATTRIBUTE = "data-kite-text";
const APP_FONT_FALLBACK = "var(--font-geist-sans), system-ui, sans-serif";

// Same as the links the sender wrote (target and rel), plus nofollow: nobody vouched for these.
const LINKIFIED_ANCHOR_ATTRIBUTES = { target: "_blank", rel: "noopener noreferrer nofollow" };

const PURIFY_CONFIG: Config & { RETURN_DOM: true } = {
	ALLOWED_TAGS,
	ALLOWED_ATTR: ALLOWED_ATTRIBUTES,
	ADD_FORBID_CONTENTS: DROP_CONTENT_TAGS,
	ALLOW_DATA_ATTR: false,
	ALLOW_ARIA_ATTR: false,
	ALLOW_UNKNOWN_PROTOCOLS: false,
	RETURN_DOM: true,
};

type SanitizerWindow = WindowLike & { location: { origin: string } };
type StyledElement = Element & ElementCSSInlineStyle;

function hasInlineStyle(element: Element): element is StyledElement {
	return "style" in element && typeof (element as StyledElement).style?.getPropertyValue === "function";
}

function parseUrl(value: string, origin: string, options: SanitizeEmailHtmlOptions): URL | null {
	try {
		return options.forOutgoing ? new URL(value) : new URL(value, origin);
	} catch {
		return null;
	}
}

function isSafeLinkUrl(value: string, origin: string, options: SanitizeEmailHtmlOptions): boolean {
	const url = parseUrl(value, origin, options);
	return !!url && ["http:", "https:", "mailto:", "tel:"].includes(url.protocol);
}

function isLocalImageUrl(value: string, options: SanitizeEmailHtmlOptions): boolean {
	if (!options.forOutgoing && value.startsWith("/api/messages/")) return true;
	// An imported draft names its inline attachments by Content-ID, and so does a forwarded quote; dropping the
	// reference would lose the image. cid: never fetches anything.
	if ((options.forOutgoing || options.keepCid) && /^cid:[^\s"'<>]+$/i.test(value)) return true;
	return /^data:image\/(?:gif|jpeg|png|webp);base64,/i.test(value);
}

function isSafeImageUrl(value: string, origin: string, options: SanitizeEmailHtmlOptions): boolean {
	if (isLocalImageUrl(value, options)) return true;
	const url = parseUrl(value, origin, options);
	if (!url) return false;
	return options.forOutgoing ? url.protocol === "https:" : url.protocol === "http:" || url.protocol === "https:";
}

/** Remote images (not this origin's, not inline data) go through the proxy when it is asked for. */
function displayedImageUrl(src: string, origin: string, options: SanitizeEmailHtmlOptions): string {
	if (!options.proxyRemoteImagesFor || options.forOutgoing || isLocalImageUrl(src, options)) return src;
	const url = parseUrl(src, origin, options);
	if (!url || url.origin === origin || (url.protocol !== "http:" && url.protocol !== "https:")) return src;
	return remoteImageProxyUrl(options.proxyRemoteImagesFor, url.href);
}

/** Reads the parsed `color` and `background-color`, so text that merely mentions a style never counts. */
function noteColours(element: StyledElement, colours: EmailColourFacts): void {
	if (paintsBackground(element.style.getPropertyValue("background-color"))) colours.background = true;
	const text = parseCssColour(element.style.getPropertyValue("color"));
	// Faint or transparent text is hidden on purpose (preheaders, spacers); dark mode must not reveal it.
	if (!text || text.alpha < MIN_VISIBLE_ALPHA) return;
	if (isNearBlackNeutral(text.rgb)) {
		colours.neutral = true;
		element.setAttribute(NEUTRAL_TEXT_ATTRIBUTE, "neutral");
	} else if (isUnreadableOnDark(text.rgb)) {
		colours.unreadable = true;
	}
}

function isShortCell(element: Element): boolean {
	const tag = element.tagName.toLowerCase();
	if (tag !== "td" && tag !== "th") return false;
	return (element.textContent ?? "").replace(/\s+/g, " ").trim().length <= SHORT_CELL_CHARS;
}

/** Declarations the reader leaves out although they are allowed: ones that would widen the mail or double a bar. */
function isDisplayedDeclaration(element: Element, property: string, value: string): boolean {
	if (NO_WRAP_PROPERTIES.has(property) && NO_WRAP_VALUE.test(value)) return isShortCell(element);
	if (WRAP_WORD_PROPERTIES.has(property)) return BREAKS_LONG_WORDS.test(value);
	// The frame draws a quote's bar on the reading start side; Gmail's own `border-left` would add a second one in
	// right-to-left mail.
	return !(property.startsWith("border") && element.tagName.toLowerCase() === "blockquote");
}

function sanitizeStyle(element: StyledElement, options: SanitizeEmailHtmlOptions): void {
	if (options.colours && !options.forOutgoing) noteColours(element, options.colours);
	const safe = (element.ownerDocument.createElement("span") as StyledElement).style;
	for (const property of Array.from(element.style)) {
		if (!ALLOWED_STYLE_PROPERTIES.has(property) && !ALLOWED_STYLE_LONGHANDS.has(property)) continue;
		if (property === "font-family" && options.dropFontFamily) continue;
		const value = element.style.getPropertyValue(property);
		if (UNSAFE_STYLE_VALUE.test(value)) continue;
		if (!options.forOutgoing && !isDisplayedDeclaration(element, property, value)) continue;
		const safeValue = property === "font-family" && !options.forOutgoing ? `${value}, ${APP_FONT_FALLBACK}` : value;
		safe.setProperty(property, safeValue);
	}
	const declarations = safe.cssText.trim().replace(/;$/, "");
	if (declarations) {
		element.setAttribute("style", declarations);
	} else {
		element.removeAttribute("style");
	}
}

function styleQuoteIntroductions(root: Element): void {
	for (const blockquote of Array.from(root.querySelectorAll("blockquote"))) {
		const introduction = blockquote.previousElementSibling;
		if (
			introduction &&
			hasInlineStyle(introduction) &&
			/^On\b[\s\S]*\bwrote:\s*$/i.test(introduction.textContent?.trim() ?? "") &&
			!introduction.style.marginTop
		) {
			introduction.style.marginTop = "1.4em";
			introduction.style.paddingBottom = "0.6em";
		}
	}
}

function isZero(size: string | null | undefined): boolean {
	return !!size && Number.parseFloat(size) === 0;
}

/**
 * Whether an image shows nothing: no width (the style wins over the attribute), no height or largest width in its style,
 * or `display: none` or no opacity on it or around it. A height attribute of 0 hides nothing: mail is drawn with
 * `height: auto`. `hidden` remembers the answer for every element asked about, so a body with many pictures is walked
 * once.
 */
export function isNotDrawn(image: Element, hidden: Map<Element, boolean>): boolean {
	const style = hasInlineStyle(image) ? image.style : null;
	const sizes = [
		style?.getPropertyValue("width") || image.getAttribute("width"),
		style?.getPropertyValue("height"),
		style?.getPropertyValue("max-width"),
	];
	// On a picture `display: contents` is `display: none`; around one it is not.
	if (sizes.some(isZero) || style?.display === "contents") return true;
	const path: Element[] = [];
	let answer = false;
	for (let element: Element | null = image; element; element = element.parentElement) {
		const known = hidden.get(element);
		answer = known ?? (hasInlineStyle(element) && (element.style.display === "none" || isZero(element.style.opacity)));
		if (known !== undefined || answer) break;
		path.push(element);
	}
	for (const element of path) hidden.set(element, answer);
	return answer;
}

/** Puts the address of the message's own file where a `cid:` reference names one, and returns the file. */
function resolveInlineFile(element: Element, attribute: "href" | "src", options: SanitizeEmailHtmlOptions) {
	if (!options.inlineFiles || options.forOutgoing) return undefined;
	const value = element.getAttribute(attribute);
	const file = value === null ? undefined : options.inlineFiles.find(value);
	if (file) element.setAttribute(attribute, file.url);
	return file;
}

/**
 * A `cid:` picture that stays in the mail is written as an address, however it was spelled, so that the URL rules keep
 * it: a file name with a space in it is a common way to name one.
 */
function spellCidSource(element: Element, options: SanitizeEmailHtmlOptions): void {
	if (!options.forOutgoing && !options.keepCid) return;
	const address = cidAddress(element.getAttribute("src") ?? "");
	if (address) element.setAttribute("src", address);
}

/** Mail-specific rules on top of DOMPurify's output: URL policy, image blocking and CSS filtering. */
function finishElement(
	element: Element,
	origin: string,
	options: SanitizeEmailHtmlOptions,
	hidden: Map<Element, boolean>,
): void {
	const tag = element.tagName.toLowerCase();
	if (hasInlineStyle(element)) sanitizeStyle(element, options);
	if (!options.forOutgoing && element.hasAttribute("nowrap") && !isShortCell(element))
		element.removeAttribute("nowrap");

	if (tag === "a") {
		resolveInlineFile(element, "href", options);
		const href = element.getAttribute("href");
		if (!href || !isSafeLinkUrl(href, origin, options)) {
			element.removeAttribute("href");
		} else {
			element.setAttribute("target", "_blank");
			element.setAttribute("rel", "noopener noreferrer");
		}
	}

	if (tag === "img") {
		const file = resolveInlineFile(element, "src", options);
		spellCidSource(element, options);
		const src = element.getAttribute("src");
		if (!src || !isSafeImageUrl(src, origin, options)) {
			element.remove();
			return;
		}
		if (options.blockRemoteImages && !isLocalImageUrl(src, options)) {
			if (options.stats) options.stats.blockedRemoteImages += 1;
			element.remove();
			return;
		}
		element.setAttribute("src", displayedImageUrl(src, origin, options));
		element.setAttribute("loading", "lazy");
		element.setAttribute("referrerpolicy", "no-referrer");
		if (file?.drawable && !isNotDrawn(element, hidden)) options.inlineFiles!.shown.add(file.id);
	}
}

function createPurifier(root: SanitizerWindow): Purifier {
	const purifier = DOMPurify(root);
	purifier.addHook("uponSanitizeAttribute", (node, event) => {
		const name = event.attrName.toLowerCase();
		if (GLOBAL_ATTRIBUTES.has(name)) return;
		if (!TAG_ATTRIBUTES[node.nodeName.toLowerCase()]?.has(name)) event.keepAttr = false;
	});
	return purifier;
}

/**
 * Builds the allowlist sanitizer over a window. Browsers use the global one; tests
 * pass a jsdom window so the same DOMPurify configuration is exercised.
 */
export function createEmailHtmlSanitizer(root: SanitizerWindow): EmailHtmlSanitizer {
	const purifier = createPurifier(root);
	return (html, options = {}) => {
		if (!html) return null;
		// A leading <frameset> replaces the body, so there is no body to return.
		const body = purifier.sanitize(html, PURIFY_CONFIG) as Element | null;
		if (!body) return "";
		// DOMPurify keeps the parsed body element, so what the mail declared on <body> and <html> is still readable here.
		const direction = options.forOutgoing
			? null
			: rootDirection(body.getAttribute("dir"), body.ownerDocument?.documentElement?.getAttribute("dir"));
		styleQuoteIntroductions(body);
		const hidden = new Map<Element, boolean>();
		for (const element of Array.from(body.querySelectorAll("*"))) {
			finishElement(element, root.location.origin, options, hidden);
		}
		if (!options.forOutgoing) markLongWords(body);
		// Last, so the loop above never sees the new anchors: the linkifier only emits http, https
		// and mailto links, and leaves text inside existing links and code alone.
		if (options.linkify && !options.forOutgoing) linkifyTextNodes(body, LINKIFIED_ANCHOR_ATTRIBUTES);
		return withRootDirection(body.innerHTML, direction);
	};
}
