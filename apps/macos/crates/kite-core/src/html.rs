//! HTML text escaping for the documents the app builds itself (the reader's WKWebView document).

/// Escapes text for an HTML text node or a double-quoted attribute.
pub fn escape(text: &str) -> String {
	let mut out = String::with_capacity(text.len() + 16);
	for character in text.chars() {
		match character {
			'&' => out.push_str("&amp;"),
			'<' => out.push_str("&lt;"),
			'>' => out.push_str("&gt;"),
			'"' => out.push_str("&quot;"),
			other => out.push(other),
		}
	}
	out
}

#[cfg(test)]
mod tests {
	#[test]
	fn escapes_markup_and_quotes() {
		assert_eq!(super::escape("<a href=\"x\">R&D</a>"), "&lt;a href=&quot;x&quot;&gt;R&amp;D&lt;/a&gt;");
		assert_eq!(super::escape("plain"), "plain");
	}
}
