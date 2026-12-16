//! The composer's editor document (PLAN.md 1.2): the draft's body in a contentEditable block of a WKWebView, with the
//! script `resources/composer/editor.js`. What is shared with the reader's documents is what keeps a page from
//! reaching out: a Content-Security-Policy that loads nothing from anywhere (`default-src 'none'`), runs only the
//! editor's own script (by its nonce, so a script or an `on…` attribute in a quoted message never runs) and shows
//! only `data:` images. The app's WKWebView adds its rule list that blocks every network load and lets no navigation
//! through. The draft goes in as JSON and is put in place by the script (`innerHTML` of the editor block), so a
//! quoted message that closes a tag early stays inside the editor.

use serde_json::Value;

/// The editor's script.
pub const SCRIPT: &str = include_str!("../../../../resources/composer/editor.js");

/// The colours the document is drawn with (CSS colours), the window's.
#[derive(Clone, Debug, PartialEq)]
pub struct EditorTheme {
	pub background: String,
	pub ink: String,
	pub muted: String,
	pub link: String,
	pub dark: bool,
}

impl Default for EditorTheme {
	fn default() -> EditorTheme {
		EditorTheme {
			background: "#ffffff".into(),
			ink: "#1d1d1f".into(),
			muted: "#6e6e73".into(),
			link: "#0a66d8".into(),
			dark: false,
		}
	}
}

/// A random nonce for one document's script.
pub fn new_nonce() -> String {
	super::random_hex(16)
}

/// A CSS colour as given, or the fallback when it has anything that could end the declaration.
fn color(value: &str, fallback: &str) -> String {
	let safe = !value.is_empty() && value.chars().all(|c| c.is_ascii_alphanumeric() || " #(),.%-".contains(c));
	if safe { value.to_string() } else { fallback.to_string() }
}

/// The JSON of the draft's HTML, safe inside a `<script type="application/json">` block.
fn json_block(html: &str) -> String {
	Value::String(html.to_string()).to_string().replace('<', "\\u003c").replace('>', "\\u003e").replace('&', "\\u0026")
}

/// The editor's document for a draft's HTML.
pub fn document(html: &str, theme: &EditorTheme, nonce: &str) -> String {
	let fallback = EditorTheme::default();
	let background = color(&theme.background, &fallback.background);
	let ink = color(&theme.ink, &fallback.ink);
	let muted = color(&theme.muted, &fallback.muted);
	let link = color(&theme.link, &fallback.link);
	let scheme = if theme.dark { "dark" } else { "light" };
	let nonce: String = nonce.chars().filter(char::is_ascii_alphanumeric).collect();
	format!(
		r#"<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'nonce-{nonce}'; style-src 'unsafe-inline'; img-src data:; base-uri 'none'; form-action 'none'">
<meta name="color-scheme" content="{scheme}">
<style>
html, body {{ margin: 0; padding: 0; background: {background}; color: {ink}; color-scheme: {scheme}; }}
body {{ font: 15px/1.45 "Fira Sans", -apple-system, system-ui, sans-serif; }}
#editor {{ min-height: 100vh; box-sizing: border-box; padding: 14px 18px 40px; outline: none; overflow-wrap: anywhere; }}
#editor:empty::before {{ content: "Write your message"; color: {muted}; }}
a {{ color: {link}; }}
blockquote, .kite-quote {{ margin: 0.6em 0; padding-inline-start: 0.9em; border-inline-start: 2px solid {muted}; color: {muted}; }}
.kite-quote blockquote {{ border: 0; padding: 0; margin: 0; }}
img {{ max-width: 100%; height: auto; }}
</style></head>
<body><div id="editor" contenteditable="true" spellcheck="true" role="textbox" aria-multiline="true" aria-label="Message"></div>
<script type="application/json" id="initial">{initial}</script>
<script nonce="{nonce}">{script}</script>
</body></html>"#,
		initial = json_block(html),
		script = SCRIPT.replace("</script", "<\\/script"),
	)
}

/// What the editor says.
#[derive(Clone, Debug, PartialEq)]
pub enum EditorMessage {
	/// The draft is in the editor (its HTML as the editor holds it, and its text).
	Ready { html: String, text: String },
	/// The body changed.
	Input { html: String, text: String },
	/// A typed key: milliseconds to the change in the page, and to the next frame drawn (None: no frame came).
	Latency { handled: f64, frame: Option<f64> },
}

impl EditorMessage {
	/// Reads one message (the JSON string the script posts); None for anything else.
	pub fn parse(message: &str) -> Option<EditorMessage> {
		let value: Value = serde_json::from_str(message).ok()?;
		let text = |name: &str| value.get(name).and_then(Value::as_str).map(String::from);
		match value.get("type")?.as_str()? {
			"ready" => Some(EditorMessage::Ready { html: text("html")?, text: text("text")? }),
			"input" => Some(EditorMessage::Input { html: text("html")?, text: text("text")? }),
			"latency" => {
				let handled = value.get("handled")?.as_f64().filter(|ms| ms.is_finite() && *ms >= 0.)?;
				let frame = value.get("frame").and_then(Value::as_f64).filter(|ms| ms.is_finite() && *ms >= 0.);
				Some(EditorMessage::Latency { handled, frame })
			}
			_ => None,
		}
	}
}

/// A formatting command of the composer's toolbar.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Format {
	Bold,
	Italic,
	Underline,
	Bullets,
	Numbers,
	Quote,
	/// A link to this address on the selection.
	Link(String),
	Unlink,
	Clear,
}

impl Format {
	/// The script that applies it.
	pub fn script(&self) -> String {
		let (command, value) = match self {
			Format::Bold => ("bold", None),
			Format::Italic => ("italic", None),
			Format::Underline => ("underline", None),
			Format::Bullets => ("insertUnorderedList", None),
			Format::Numbers => ("insertOrderedList", None),
			Format::Quote => ("formatBlock", Some("blockquote".to_string())),
			Format::Link(address) => ("createLink", Some(address.clone())),
			Format::Unlink => ("unlink", None),
			Format::Clear => ("removeFormat", None),
		};
		let value = value.map_or("null".to_string(), |value| Value::String(value).to_string());
		format!("window.kite && window.kite.exec({}, {value});", Value::String(command.into()))
	}
}

/// The address a typed link goes to: `https://` added when no scheme was typed, and only web and mail addresses.
pub fn link_address(typed: &str) -> Option<String> {
	let typed = typed.trim();
	if typed.is_empty() || typed.chars().any(char::is_whitespace) {
		return None;
	}
	let lower = typed.to_ascii_lowercase();
	if lower.starts_with("https://") || lower.starts_with("http://") || lower.starts_with("mailto:") {
		return Some(typed.to_string());
	}
	if lower.contains(':') && !lower.contains('.') {
		return None;
	}
	if super::is_address(typed) {
		return Some(format!("mailto:{typed}"));
	}
	if lower.split(['/', '?', '#']).next().is_some_and(|host| host.contains('.') && !host.contains(':')) {
		return Some(format!("https://{typed}"));
	}
	None
}

/// The script that hands the editor's contents back at once (before a window closes).
pub const FLUSH: &str = "window.kite && window.kite.flush();";
/// The script that puts the caret in the editor.
pub const FOCUS: &str = "window.kite && window.kite.focus();";

#[cfg(test)]
mod tests {
	use super::*;

	#[test]
	fn the_document_runs_only_its_own_script_and_keeps_the_draft_as_data() {
		let draft =
			r#"<p>Hi</p></div><script>alert(1)</script><img src="https://tracker.example/x.png" onerror="x()">"#;
		let page = document(draft, &EditorTheme::default(), "abc123");
		assert!(page.contains("default-src 'none'; script-src 'nonce-abc123'"));
		assert!(page.contains("<script nonce=\"abc123\">"));
		assert_eq!(page.matches("<script").count(), 2, "the data block and the editor's script, nothing of the draft");
		assert!(!page.contains("</div><script>alert"), "the draft is JSON, never markup");
		let start = page.find("id=\"initial\">").unwrap() + "id=\"initial\">".len();
		let end = start + page[start..].find("</script>").unwrap();
		let back: String = serde_json::from_str(&page[start..end]).unwrap();
		assert_eq!(back, draft, "and it comes back whole");
		assert!(page.contains("window.kite = {"));
	}

	#[test]
	fn colours_that_could_end_the_style_are_not_used() {
		let theme = EditorTheme { background: "red; } body { display: none".into(), ..EditorTheme::default() };
		let page = document("", &theme, "n");
		assert!(page.contains("background: #ffffff;"));
		let theme = EditorTheme { background: "rgba(10, 20, 30, 0.9)".into(), dark: true, ..EditorTheme::default() };
		let page = document("", &theme, "n\"><script>");
		assert!(page.contains("background: rgba(10, 20, 30, 0.9);"));
		assert!(page.contains("color-scheme: dark"));
		assert!(page.contains("'nonce-nscript'"), "only the nonce's letters and digits");
	}

	#[test]
	fn messages_are_read_or_ignored() {
		assert_eq!(
			EditorMessage::parse(r#"{"type":"input","html":"<p>a</p>","text":"a"}"#),
			Some(EditorMessage::Input { html: "<p>a</p>".into(), text: "a".into() })
		);
		assert_eq!(
			EditorMessage::parse(r#"{"type":"latency","handled":1.5,"frame":7.25}"#),
			Some(EditorMessage::Latency { handled: 1.5, frame: Some(7.25) })
		);
		assert_eq!(
			EditorMessage::parse(r#"{"type":"latency","handled":2,"frame":null}"#),
			Some(EditorMessage::Latency { handled: 2.0, frame: None })
		);
		assert_eq!(EditorMessage::parse(r#"{"type":"latency","handled":-1}"#), None);
		assert_eq!(EditorMessage::parse(r#"{"type":"input","html":3}"#), None);
		assert_eq!(EditorMessage::parse(r#"{"type":"other"}"#), None);
		assert_eq!(EditorMessage::parse("not json"), None);
	}

	#[test]
	fn formatting_is_a_call_with_its_value_as_json() {
		assert_eq!(Format::Bold.script(), r#"window.kite && window.kite.exec("bold", null);"#);
		assert_eq!(Format::Quote.script(), r#"window.kite && window.kite.exec("formatBlock", "blockquote");"#);
		assert_eq!(
			Format::Link("https://a.example/\"); alert(1); (\"".into()).script(),
			r#"window.kite && window.kite.exec("createLink", "https://a.example/\"); alert(1); (\"");"#
		);
	}

	#[test]
	fn a_typed_link_becomes_a_web_or_mail_address() {
		assert_eq!(link_address("example.com/a?b").as_deref(), Some("https://example.com/a?b"));
		assert_eq!(link_address(" https://x.example ").as_deref(), Some("https://x.example"));
		assert_eq!(link_address("sam@sender.test").as_deref(), Some("mailto:sam@sender.test"));
		assert_eq!(link_address("mailto:sam@sender.test").as_deref(), Some("mailto:sam@sender.test"));
		assert_eq!(link_address("javascript:alert(1)"), None);
		assert_eq!(link_address("file:///etc/passwd"), None);
		assert_eq!(link_address("two words.com"), None);
		assert_eq!(link_address("localhost"), None);
		assert_eq!(link_address(""), None);
	}
}
