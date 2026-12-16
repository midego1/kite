//! The composer's editor document (PLAN.md 1.2): the draft's body in a contentEditable block of a WKWebView, with the
//! script `resources/composer/editor.js`. What is shared with the reader's documents is what keeps a page from
//! reaching out: a Content-Security-Policy that loads nothing from anywhere (`default-src 'none'`), runs only the
//! editor's own script (by its nonce, so a script or an `on…` attribute in a quoted message never runs) and shows
//! only `data:` images. The app's WKWebView adds its rule list that blocks every network load and lets no navigation
//! through. The draft goes in as JSON; the script parses it in an inert document (`DOMParser`: nothing in it runs
//! or loads) and builds the editor's content again element by element from the web's allowlist of tags, attributes
//! and styles, so a quoted message can neither run anything nor close the editor block early.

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

/// A fresh nonce for one document's scripts: 128 bits from the system's random source, made for each document and
/// kept nowhere else, so nothing in a draft can know it.
fn new_nonce() -> String {
	super::random_hex(16)
}

/// A CSS colour as given, or the fallback when it has anything that could end the declaration.
fn color(value: &str, fallback: &str) -> String {
	let safe = !value.is_empty() && value.chars().all(|c| c.is_ascii_alphanumeric() || " #(),.%-".contains(c));
	if safe { value.to_string() } else { fallback.to_string() }
}

/// The draft's HTML as a JavaScript string literal (JSON) that cannot end its script element: `<`, `>`, `&` and the
/// line separators are escaped.
fn script_string(html: &str) -> String {
	Value::String(html.to_string())
		.to_string()
		.replace('<', "\\u003c")
		.replace('>', "\\u003e")
		.replace('&', "\\u0026")
		.replace('\u{2028}', "\\u2028")
		.replace('\u{2029}', "\\u2029")
}

/// The editor's document for a draft's HTML, with a fresh nonce. The draft is handed to the editor's script as a
/// string (`KITE_DRAFT`), never as markup: the script rebuilds what the web composer allows from it.
pub fn document(html: &str, theme: &EditorTheme) -> String {
	let nonce = new_nonce();
	let fallback = EditorTheme::default();
	let background = color(&theme.background, &fallback.background);
	let ink = color(&theme.ink, &fallback.ink);
	let muted = color(&theme.muted, &fallback.muted);
	let link = color(&theme.link, &fallback.link);
	let scheme = if theme.dark { "dark" } else { "light" };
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
<script nonce="{nonce}">var KITE_DRAFT = {draft};</script>
<script nonce="{nonce}">{script}</script>
</body></html>"#,
		draft = script_string(html),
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
	/// The body as it is, in answer to [`flush_script`] with `token`.
	Flushed { token: u64, html: String, text: String },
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
			"flushed" => Some(EditorMessage::Flushed {
				token: value.get("token")?.as_u64()?,
				html: text("html")?,
				text: text("text")?,
			}),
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
	if let Some(rest) = ["https://", "http://"].iter().find_map(|scheme| lower.strip_prefix(scheme)) {
		// A web address needs a host: `https://` alone is refused by the editor, so the field stays open.
		let host = rest.split(['/', '?', '#']).next().unwrap_or_default();
		let host = host.rsplit_once('@').map_or(host, |(_, host)| host);
		let name = host
			.rsplit_once(':')
			.map_or(host, |(name, port)| if port.chars().all(|c| c.is_ascii_digit()) { name } else { host });
		return (!name.is_empty() && !name.contains(':')).then(|| typed.to_string());
	}
	if let Some(rest) = lower.strip_prefix("mailto:") {
		let address = rest.split('?').next().unwrap_or_default();
		return super::is_address(address).then(|| typed.to_string());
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

/// The script that asks for the body at once, answered with [`EditorMessage::Flushed`] carrying `token`: a change
/// handed over before it (an older [`EditorMessage::Input`]) is not that answer.
pub fn flush_script(token: u64) -> String {
	format!("window.kite && window.kite.flushed({token});")
}
/// The script that puts the caret in the editor.
pub const FOCUS: &str = "window.kite && window.kite.focus();";

#[cfg(test)]
mod tests {
	use super::*;

	/// The nonce a page's policy names, and the nonces its script elements carry.
	fn nonces(page: &str) -> (String, Vec<String>) {
		let policy = page.split("'nonce-").nth(1).unwrap().split('\'').next().unwrap().to_string();
		let scripts = page.split("<script").skip(1).map(|tag| tag.split('>').next().unwrap().to_string()).collect();
		(policy, scripts)
	}

	#[test]
	fn the_document_runs_only_its_own_scripts_and_keeps_the_draft_as_a_string() {
		let draft = "<p>Hi</p></div></script><script>alert(1)</script><img src=\"https://tracker.example/x.png\" \
		             onerror=\"x()\">\u{2028}<!--";
		let page = document(draft, &EditorTheme::default());
		let (nonce, scripts) = nonces(&page);
		assert_eq!(nonce.len(), 32, "128 random bits");
		assert!(nonce.chars().all(|c| c.is_ascii_hexdigit()));
		assert!(page.contains(&format!("default-src 'none'; script-src 'nonce-{nonce}'")));
		assert_eq!(scripts, vec![format!(" nonce=\"{nonce}\""); 2], "the draft and the editor's script, nothing else");
		assert!(!page.contains("</div></script>") && !page.contains("<script>alert"), "the draft is never markup");
		let start = page.find("var KITE_DRAFT = ").unwrap() + "var KITE_DRAFT = ".len();
		let end = start + page[start..].find(";</script>").unwrap();
		assert!(!page[start..end].contains(['<', '>', '&', '\u{2028}']));
		let back: String = serde_json::from_str(&page[start..end]).unwrap();
		assert_eq!(back, draft, "and it comes back whole");
		assert!(page.contains("window.kite = {"));
	}

	#[test]
	fn every_document_gets_a_fresh_nonce() {
		let pages: Vec<String> = (0..8).map(|_| nonces(&document("", &EditorTheme::default())).0).collect();
		let distinct: std::collections::HashSet<&String> = pages.iter().collect();
		assert_eq!(distinct.len(), pages.len());
	}

	#[test]
	fn colours_that_could_end_the_style_are_not_used() {
		let theme = EditorTheme { background: "red; } body { display: none".into(), ..EditorTheme::default() };
		let page = document("", &theme);
		assert!(page.contains("background: #ffffff;"));
		let theme = EditorTheme { background: "rgba(10, 20, 30, 0.9)".into(), dark: true, ..EditorTheme::default() };
		let page = document("", &theme);
		assert!(page.contains("background: rgba(10, 20, 30, 0.9);"));
		assert!(page.contains("color-scheme: dark"));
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
		assert_eq!(
			EditorMessage::parse(r#"{"type":"flushed","token":3,"html":"<p>a</p>","text":"a"}"#),
			Some(EditorMessage::Flushed { token: 3, html: "<p>a</p>".into(), text: "a".into() })
		);
		assert_eq!(EditorMessage::parse(r#"{"type":"flushed","html":"<p>a</p>","text":"a"}"#), None);
		assert_eq!(flush_script(3), "window.kite && window.kite.flushed(3);");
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
		assert_eq!(link_address("https://"), None);
		assert_eq!(link_address("http:///path"), None);
		assert_eq!(link_address("mailto:"), None);
		assert_eq!(link_address("https://example.com:8443/x").as_deref(), Some("https://example.com:8443/x"));
		assert_eq!(
			link_address("mailto:sam@sender.test?subject=Hi").as_deref(),
			Some("mailto:sam@sender.test?subject=Hi")
		);
		assert_eq!(link_address(""), None);
	}
}
