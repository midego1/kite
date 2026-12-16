// The composer's editor (docs/macos-app/PLAN.md 1.2 and phase 4): the body of a message, written in a
// contentEditable block inside a WKWebView, so typing gets the Mac's input methods, spelling, autocorrection,
// dictation and Services. kite_core::compose::editor puts this script in the editor's document with a nonce; the
// app talks to it through `window.kite` and hears it through the `kite` message handler, one JSON string a message:
//
// - `{ type: "ready", html, text }` once the draft is in, and `{ type: "input", html, text }` a moment after a change
//   (at once on `kite.flush()`): the HTML as written and its text/plain alternative, the web composer's rules;
// - `{ type: "latency", handled, frame }`: for a typed key, the milliseconds from the key to the change made in the
//   page, and to the next frame drawn (null when no frame came within FRAME_WAIT_MS, as in a window not on screen).

/* global KITE_DRAFT -- the draft, set by the document's first script */

(() => {
	const editor = document.getElementById("editor");
	const INPUT_DELAY_MS = 200;
	const FRAME_WAIT_MS = 250;
	const COMMANDS = new Set([
		"bold",
		"italic",
		"underline",
		"insertUnorderedList",
		"insertOrderedList",
		"createLink",
		"unlink",
		"formatBlock",
		"removeFormat",
	]);
	const BLOCK_TAGS = new Set([
		"p",
		"div",
		"li",
		"tr",
		"h1",
		"h2",
		"h3",
		"h4",
		"h5",
		"h6",
		"pre",
		"blockquote",
		"ul",
		"ol",
		"table",
	]);

	const BLOCK_FORMATS = new Set(["blockquote", "div", "p"]);

	// The draft's HTML holds mail from other people (a quoted reply, a forward, a draft written elsewhere), so it is
	// never put in as HTML: it is parsed in an inert document (no scripts run, nothing loads) and only what the web
	// composer keeps is rebuilt in this one, element by element. The rules are the web's outgoing allowlist
	// (sanitizeEmailHtml with forOutgoing, src/app/(dashboard)/inbox/[messageId]/email-html-sanitizer-utils.ts),
	// plus the marker of the folded quote (on a top-level block only), which the web adds after sanitizing.
	const ALLOWED_TAGS = new Set(
		(
			"a abbr address b blockquote br caption code col colgroup dd del div dl dt em figcaption figure h1 h2 h3 h4 " +
			"h5 h6 hr i img ins kbd li ol p pre q s samp small span strike strong sub sup table tbody td tfoot th thead " +
			"tr u ul"
		).split(" "),
	);
	// Outside the allowlist an element is unwrapped and keeps its text, except these.
	const DROP_CONTENT_TAGS = new Set(
		"base button embed form iframe input link math meta object option script select style svg textarea template head title noscript".split(
			" ",
		),
	);
	const GLOBAL_ATTRIBUTES = new Set(["dir", "lang", "title"]);
	const TAG_ATTRIBUTES = {
		a: new Set(["href"]),
		blockquote: new Set(["cite"]),
		col: new Set(["span", "width"]),
		div: new Set(["data-kite-signature", "data-mailflare-signature"]),
		img: new Set(["alt", "height", "src", "width"]),
		li: new Set(["value"]),
		ol: new Set(["start", "type"]),
		table: new Set(["border", "cellpadding", "cellspacing", "width"]),
		td: new Set(["align", "colspan", "nowrap", "rowspan", "valign", "width"]),
		th: new Set(["align", "colspan", "nowrap", "rowspan", "scope", "valign", "width"]),
	};
	const QUOTE_MARKERS = [
		["kite-quote", "data-kite-quote"],
		["mailflare-quote", "data-mailflare-quote"],
	];
	const STYLE_PROPERTIES = new Set([
		..."background-color border border-bottom border-color border-left border-radius border-right border-style border-top border-width color display font-family font-size font-style font-weight height letter-spacing line-height margin margin-bottom margin-left margin-right margin-top max-width min-width opacity padding padding-bottom padding-left padding-right padding-top text-align text-decoration text-indent text-transform vertical-align white-space width word-break word-wrap".split(
			" ",
		),
		...["top", "right", "bottom", "left"].flatMap((side) =>
			["width", "style", "color"].map((part) => `border-${side}-${part}`),
		),
		...["top-left", "top-right", "bottom-right", "bottom-left"].map((corner) => `border-${corner}-radius`),
		..."overflow-wrap text-decoration-color text-decoration-line text-decoration-style text-decoration-thickness text-wrap text-wrap-mode white-space-collapse".split(
			" ",
		),
	]);
	const UNSAFE_STYLE_VALUE = /url\s*\(|expression\s*\(|javascript:|@import|behavior\s*:|-moz-binding/i;
	const LINK_PROTOCOLS = new Set(["http:", "https:", "mailto:", "tel:"]);

	function absoluteUrl(value) {
		try {
			return new URL(value);
		} catch {
			return null;
		}
	}

	function isSafeLink(value) {
		const url = typeof value === "string" ? absoluteUrl(value) : null;
		return !!url && LINK_PROTOCOLS.has(url.protocol);
	}

	function isSafeImage(value) {
		if (/^cid:[^\s"'<>]+$/i.test(value)) return true;
		if (/^data:image\/(?:gif|jpeg|png|webp);base64,/i.test(value)) return true;
		return absoluteUrl(value)?.protocol === "https:";
	}

	function copyStyle(source, target) {
		const style = source.style;
		if (!style) return;
		for (const property of Array.from(style)) {
			if (!STYLE_PROPERTIES.has(property)) continue;
			const value = style.getPropertyValue(property);
			if (!UNSAFE_STYLE_VALUE.test(value)) target.style.setProperty(property, value);
		}
		if (!target.style.cssText.trim()) target.removeAttribute("style");
	}

	// A copy of `source` in this document with only the allowed parts, or null when it is left out.
	function cleanElement(source, tag, top) {
		if (tag === "img" && !isSafeImage(source.getAttribute("src") ?? "")) return null;
		const target = document.createElement(tag);
		if (tag === "div" && top) {
			const marker = QUOTE_MARKERS.find(
				([name, data]) => source.getAttribute("class") === name && source.getAttribute(data) === "1",
			);
			if (marker) {
				target.setAttribute("class", marker[0]);
				target.setAttribute(marker[1], "1");
			}
		}
		for (const attribute of Array.from(source.attributes)) {
			const name = attribute.name.toLowerCase();
			if (!GLOBAL_ATTRIBUTES.has(name) && !TAG_ATTRIBUTES[tag]?.has(name)) continue;
			if (name === "href" && !isSafeLink(attribute.value)) continue;
			target.setAttribute(name, attribute.value);
		}
		copyStyle(source, target);
		if (tag === "a" && target.hasAttribute("href")) {
			target.setAttribute("target", "_blank");
			target.setAttribute("rel", "noopener noreferrer");
		}
		return target;
	}

	function appendClean(source, parent, top) {
		for (const node of Array.from(source.childNodes)) {
			if (node.nodeType === Node.TEXT_NODE) {
				parent.appendChild(document.createTextNode(node.data));
				continue;
			}
			if (node.nodeType !== Node.ELEMENT_NODE) continue;
			const tag = node.localName;
			if (node.namespaceURI !== "http://www.w3.org/1999/xhtml" || DROP_CONTENT_TAGS.has(tag)) continue;
			if (!ALLOWED_TAGS.has(tag)) {
				appendClean(node, parent, top);
				continue;
			}
			const copy = cleanElement(node, tag, top);
			if (!copy) continue;
			appendClean(node, copy, false);
			parent.appendChild(copy);
		}
	}

	function sanitized(html) {
		const fragment = document.createDocumentFragment();
		if (typeof html !== "string" || !html) return fragment;
		const parsed = new DOMParser().parseFromString(html, "text/html");
		appendClean(parsed.body, fragment, true);
		return fragment;
	}

	function post(message) {
		const handler = window.webkit?.messageHandlers?.kite;
		if (handler) handler.postMessage(JSON.stringify(message));
	}

	// The text/plain alternative, as the web's htmlToPlainText makes it (src/components/compose/rich-text-utils.ts):
	// blocks become lines, lists get bullets or numbers, quotes the "> " prefix, a link its address after its text.
	function plainText(root) {
		return renderChildren(root, { listDepth: 0, ordered: [] })
			.replace(/(?<![ \t])[ \t]+\n/g, "\n")
			.replace(/\n{3,}/g, "\n\n")
			.trim();
	}

	function renderChildren(element, state) {
		return Array.from(element.childNodes)
			.map((child) => renderNode(child, state))
			.join("");
	}

	function renderList(element, tag, state) {
		const next = { listDepth: state.listDepth + 1, ordered: [...state.ordered, tag === "ol" ? 0 : null] };
		const index = next.ordered.length - 1;
		const items = Array.from(element.children)
			.map((child) => {
				if (next.ordered[index] !== null) next.ordered[index] += 1;
				const marker = next.ordered[index] !== null ? `${next.ordered[index]}. ` : "- ";
				return `${"  ".repeat(state.listDepth)}${marker}${renderChildren(child, next).trim()}`;
			})
			.join("\n");
		return `\n${items}\n`;
	}

	function normalizeAddress(value) {
		const parts = /^((?:[a-z][a-z0-9+.-]*:\/\/)?[^/?#]*)([\s\S]*)$/i.exec(value);
		return parts ? `${parts[1].toLowerCase()}${parts[2]}` : value;
	}

	function isShownAddress(href, text) {
		const shown = text.trim();
		const target = normalizeAddress(href);
		return [shown, `https://${shown}`, `http://${shown}`].some((candidate) => normalizeAddress(candidate) === target);
	}

	function renderNode(node, state) {
		if (node.nodeType === Node.TEXT_NODE) return (node.textContent ?? "").replace(/\s+/g, " ");
		if (node.nodeType !== Node.ELEMENT_NODE) return "";
		const tag = node.tagName.toLowerCase();
		if (tag === "br") return "\n";
		if (tag === "style" || tag === "script" || tag === "head") return "";
		if (tag === "ul" || tag === "ol") return renderList(node, tag, state);
		let inner = renderChildren(node, state);
		if (tag === "a") {
			const href = node.getAttribute("href") ?? "";
			if (href && !href.startsWith("mailto:") && !isShownAddress(href, inner)) inner = `${inner} (${href})`;
		}
		if (tag === "blockquote") {
			const quoted = inner
				.trim()
				.split("\n")
				.map((line) => `> ${line}`)
				.join("\n");
			return `\n${quoted}\n`;
		}
		return BLOCK_TAGS.has(tag) ? `\n${inner}\n` : inner;
	}

	function contents(type) {
		return { type, html: editor.innerHTML, text: plainText(editor) };
	}

	let waiting = null;

	function flush() {
		if (waiting !== null) clearTimeout(waiting);
		waiting = null;
		post(contents("input"));
	}

	// The body as it is now, at once, answered with the number the app asked with: closing waits for this answer,
	// not for a change handed over before it.
	function flushed(token) {
		if (waiting !== null) clearTimeout(waiting);
		waiting = null;
		post({ ...contents("flushed"), token });
	}

	function schedule() {
		if (waiting !== null) clearTimeout(waiting);
		waiting = setTimeout(flush, INPUT_DELAY_MS);
	}

	// When the key that is being measured went down (its event's time), or null.
	let pressed = null;

	function measure(from) {
		const handled = Math.max(0, performance.now() - from);
		let sent = false;
		const send = (frame) => {
			if (sent) return;
			sent = true;
			post({ type: "latency", handled, frame });
		};
		requestAnimationFrame(() => send(Math.max(0, performance.now() - from)));
		setTimeout(() => send(null), FRAME_WAIT_MS);
	}

	editor.addEventListener("keydown", (event) => {
		if (!event.isComposing) pressed = event.timeStamp;
	});
	editor.addEventListener("beforeinput", (event) => {
		if (pressed === null && !event.isComposing) pressed = event.timeStamp;
	});
	editor.addEventListener("input", (event) => {
		if (event.isComposing) return;
		if (pressed !== null) measure(pressed);
		pressed = null;
		schedule();
	});
	editor.addEventListener("compositionend", schedule);
	editor.addEventListener("blur", () => {
		if (waiting !== null) flush();
	});

	function exec(command, value) {
		if (!COMMANDS.has(command)) return false;
		if (command === "createLink" && !isSafeLink(value)) return false;
		if (command === "formatBlock" && !BLOCK_FORMATS.has(value)) return false;
		editor.focus();
		const done = document.execCommand(command, false, value ?? null);
		schedule();
		return done;
	}

	// Typed text only: what is pasted or dropped goes in as plain text, as in the web composer, so no markup from
	// another page or app ever reaches the draft.
	function insertPlain(event, data) {
		event.preventDefault();
		const text = data?.getData("text/plain") ?? "";
		if (text) document.execCommand("insertText", false, text);
	}
	editor.addEventListener("paste", (event) => insertPlain(event, event.clipboardData));
	editor.addEventListener("drop", (event) => insertPlain(event, event.dataTransfer));

	// The draft, as kite_core::compose::editor::document hands it over: a string, rebuilt here as allowed elements.
	editor.replaceChildren(sanitized(typeof KITE_DRAFT === "string" ? KITE_DRAFT : ""));

	window.kite = {
		exec,
		flush,
		flushed,
		focus: () => editor.focus(),
		text: () => plainText(editor),
		html: () => editor.innerHTML,
	};
	post(contents("ready"));
})();
