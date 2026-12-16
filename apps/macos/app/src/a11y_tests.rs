//! The VoiceOver audit (PLAN.md 1.3, "Toegankelijkheid moet met de hand"): GPUI tells VoiceOver only about an element
//! that has an id and a role, and says only its label (plain text inside it is not read). So every element given a
//! role here and in the kit must also carry `aria_label`, and every `div()` that answers a click must have all
//! three. This reads the source of the app and of `kite-glass` and names each element that misses one, with its
//! file and line. What it cannot see (a role or label set by a helper the element is made with) passes; the manual
//! round in `apps/macos/docs/voiceover.md` covers that.

use std::path::{Path, PathBuf};

/// Every `.rs` file under `dir`.
fn sources(dir: &Path, into: &mut Vec<PathBuf>) {
	for entry in std::fs::read_dir(dir).unwrap().flatten() {
		let path = entry.path();
		if path.is_dir() {
			sources(&path, into);
		} else if path.extension().is_some_and(|extension| extension == "rs") {
			into.push(path);
		}
	}
}

/// Where the file's test module starts: `#[cfg(test)]` over a `mod` with a body. A `mod name;` under it (the way
/// `main.rs` declares this file) is only a declaration, and the code after it is still checked.
fn test_module(text: &str) -> Option<usize> {
	let mut from = 0;
	while let Some(found) = text[from..].find("#[cfg(test)]\nmod ") {
		let at = from + found;
		let rest = &text[at + "#[cfg(test)]\nmod ".len()..];
		let name = rest.find(|c: char| !(c.is_alphanumeric() || c == '_')).unwrap_or(rest.len());
		if rest[name..].trim_start().starts_with('{') {
			return Some(at);
		}
		from = at + 1;
	}
	None
}

/// The code with comments and the insides of string and character literals blanked (kept as spaces, so offsets and
/// lines stay), and the test module left out: brackets in text never count.
fn code_only(text: &str) -> Vec<u8> {
	let text = &text[..test_module(text).unwrap_or(text.len())];
	let bytes = text.as_bytes();
	let mut out = bytes.to_vec();
	let mut index = 0;
	let blank = |out: &mut Vec<u8>, from: usize, to: usize| {
		for byte in &mut out[from..to] {
			if *byte != b'\n' {
				*byte = b' ';
			}
		}
	};
	while index < bytes.len() {
		match bytes[index] {
			b'/' if bytes.get(index + 1) == Some(&b'/') => {
				let end = text[index..].find('\n').map_or(bytes.len(), |offset| index + offset);
				blank(&mut out, index, end);
				index = end;
			}
			b'"' => {
				let start = index;
				index += 1;
				while index < bytes.len() && bytes[index] != b'"' {
					index += if bytes[index] == b'\\' { 2 } else { 1 };
				}
				blank(&mut out, start + 1, index.min(bytes.len()));
				index += 1;
			}
			b'r' if bytes.get(index + 1) == Some(&b'#') || bytes.get(index + 1) == Some(&b'"') => {
				let hashes = bytes[index + 1..].iter().take_while(|byte| **byte == b'#').count();
				if bytes.get(index + 1 + hashes) != Some(&b'"') {
					index += 1;
					continue;
				}
				let close = format!("\"{}", "#".repeat(hashes));
				let body = index + 2 + hashes;
				let end = text[body..].find(&close).map_or(bytes.len(), |offset| body + offset);
				blank(&mut out, body, end);
				index = end + close.len();
			}
			b'\'' => {
				// A character literal ('(' or '\n'); a lifetime ('a) has no closing quote two or three bytes on.
				let close = if bytes.get(index + 1) == Some(&b'\\') { index + 3 } else { index + 2 };
				if bytes.get(close) == Some(&b'\'') {
					blank(&mut out, index + 1, close);
					index = close + 1;
				} else {
					index += 1;
				}
			}
			_ => index += 1,
		}
	}
	out
}

/// Where the builder chain that a method call at `at` belongs to starts and ends: back to the bracket, `,`, `;`,
/// `=` or `|` that holds it, forward to the bracket, `,` or `;` that ends it.
fn chain(code: &[u8], at: usize) -> (usize, usize) {
	let mut depth = 0i32;
	let mut start = at;
	while start > 0 {
		let byte = code[start - 1];
		match byte {
			b')' | b']' | b'}' => depth += 1,
			b'(' | b'[' | b'{' if depth == 0 => break,
			b'(' | b'[' | b'{' => depth -= 1,
			b';' | b',' | b'=' | b'|' if depth == 0 => break,
			_ => {}
		}
		start -= 1;
	}
	let mut end = at;
	depth = 0;
	while end < code.len() {
		match code[end] {
			b'(' | b'[' | b'{' => depth += 1,
			b')' | b']' | b'}' if depth == 0 => break,
			b')' | b']' | b'}' => depth -= 1,
			b';' | b',' if depth == 0 => break,
			_ => {}
		}
		end += 1;
	}
	(start, end)
}

/// The chain's own method names (`.id`, `.role`, ...), not those of what is inside its calls.
fn methods(code: &[u8]) -> Vec<String> {
	let mut names = Vec::new();
	let mut depth = 0;
	let mut index = 0;
	while index < code.len() {
		match code[index] {
			b'(' | b'[' | b'{' => depth += 1,
			b')' | b']' | b'}' => depth -= 1,
			b'.' if depth == 0 => {
				let name: String = code[index + 1..]
					.iter()
					.take_while(|byte| byte.is_ascii_alphanumeric() || **byte == b'_')
					.map(|byte| *byte as char)
					.collect();
				names.push(name);
			}
			_ => {}
		}
		index += 1;
	}
	names
}

fn occurrences<'a>(code: &'a [u8], needle: &'a str) -> impl Iterator<Item = usize> + 'a {
	(0..code.len().saturating_sub(needle.len())).filter(move |at| code[*at..].starts_with(needle.as_bytes()))
}

/// The problems in one file's code, as `line: what`.
fn problems(code: &[u8]) -> Vec<String> {
	let line = |at: usize| code[..at].iter().filter(|byte| **byte == b'\n').count() + 1;
	let mut found = Vec::new();
	for at in occurrences(code, ".role(") {
		let (start, end) = chain(code, at);
		if !methods(&code[start..end]).iter().any(|name| name == "aria_label") {
			found.push(format!("{}: a role without aria_label", line(at)));
		}
	}
	for at in occurrences(code, ".on_click(") {
		let (start, end) = chain(code, at);
		let text = String::from_utf8_lossy(&code[start..end]);
		if !text.trim_start().starts_with("div()") {
			continue;
		}
		let names = methods(&code[start..end]);
		let missing: Vec<&str> =
			["id", "role", "aria_label"].into_iter().filter(|name| !names.iter().any(|have| have == name)).collect();
		if !missing.is_empty() {
			found.push(format!("{}: a click without {}", line(at), missing.join(", ")));
		}
	}
	found
}

#[test]
fn every_element_voiceover_sees_is_named() {
	let root = Path::new(env!("CARGO_MANIFEST_DIR"));
	let mut files = Vec::new();
	sources(&root.join("src"), &mut files);
	sources(&root.join("../crates/kite-glass/src"), &mut files);
	assert!(files.len() > 20, "the sources were not found");
	let mut all = Vec::new();
	for file in &files {
		let code = code_only(&std::fs::read_to_string(file).unwrap());
		for problem in problems(&code) {
			all.push(format!("{}:{problem}", file.strip_prefix(root).unwrap_or(file).display()));
		}
	}
	assert!(all.is_empty(), "elements VoiceOver cannot name:\n{}", all.join("\n"));
}

#[test]
fn the_audit_finds_what_it_is_for() {
	let named = br#"div().id("a").role(Role::Button).aria_label("Archive").on_click(go)"#;
	assert!(problems(&code_only(std::str::from_utf8(named).unwrap())).is_empty());
	let bare = "let x = div().id(\"a\").role(Role::Status).child(\"(text, with brackets\");";
	assert_eq!(problems(&code_only(bare)), ["1: a role without aria_label"]);
	let click = "rows.child(div().on_click(go).child(text))";
	assert_eq!(problems(&code_only(click)), ["1: a click without id, role, aria_label"]);
	// A helper that names its own element is not judged here; a label inside a child is not the element's.
	let helper = "kit::glass_button(theme, \"x\", \"Close\").on_click(go)";
	assert!(problems(&code_only(helper)).is_empty());
	let inner = "div().id(\"a\").role(Role::Group).child(div().aria_label(\"x\"))";
	assert_eq!(problems(&code_only(inner)), ["1: a role without aria_label"]);
	// Only a test module with a body ends the checked code; a declared one does not.
	let declared = "#[cfg(test)]\nmod a11y_tests;\nfn f() { div().on_click(go) }\n#[cfg(test)]\nmod tests {\n div().on_click(go) }";
	assert_eq!(problems(&code_only(declared)), ["3: a click without id, role, aria_label"]);
}
