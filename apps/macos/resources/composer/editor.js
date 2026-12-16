// The composer's editor (docs/macos-app/PLAN.md 1.2 and phase 4): the body of a message, written in a
// contentEditable block inside a WKWebView, so typing gets the Mac's input methods, spelling, autocorrection,
// dictation and Services. kite_core::compose::editor puts this script in the editor's document with a nonce; the
// app talks to it through `window.kite` and hears it through the `kite` message handler, one JSON string a message:
//
// - `{ type: "ready", html, text }` once the draft is in, and `{ type: "input", html, text }` a moment after a change
//   (at once on `kite.flush()`): the HTML as written and its text/plain alternative, the web composer's rules;
// - `{ type: "latency", handled, frame }`: for a typed key, the milliseconds from the key to the change made in the
//   page, and to the next frame drawn (null when no frame came within FRAME_WAIT_MS, as in a window not on screen).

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
		editor.focus();
		const done = document.execCommand(command, false, value ?? null);
		schedule();
		return done;
	}

	const initial = document.getElementById("initial");
	editor.innerHTML = initial ? JSON.parse(initial.textContent || '""') : "";

	window.kite = {
		exec,
		flush,
		focus: () => editor.focus(),
		text: () => plainText(editor),
		html: () => editor.innerHTML,
	};
	post(contents("ready"));
})();
