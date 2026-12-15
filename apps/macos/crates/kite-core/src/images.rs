//! Images in a message's HTML (PLAN.md, section 2.2). The reader's Content-Security-Policy allows only `data:`
//! images, so nothing in a message can reach the network from the WebView: `cid:` images (part of the message) are
//! downloaded as blobs and inlined when the message opens, and remote images only when the reader asks for them,
//! fetched through Kite's image proxy (`/api/remote-images`) so the sender never sees the reader's address, then
//! inlined the same way.

use std::collections::HashMap;

use base64::Engine as _;

/// The largest image inlined, and the most image bytes one conversation inlines.
pub const MAX_IMAGE_BYTES: usize = 5 * 1024 * 1024;
pub const MAX_CONVERSATION_IMAGE_BYTES: usize = 24 * 1024 * 1024;
/// At most this many images of one message are fetched.
pub const MAX_IMAGES_PER_MESSAGE: usize = 60;

/// The `src` values of a message's `<img>` elements, as written in the HTML (entities not decoded), in order and
/// without repeats.
pub fn image_sources(html: &str) -> Vec<String> {
	let lower = html.to_ascii_lowercase();
	let mut sources = Vec::new();
	let mut from = 0;
	while let Some(found) = lower[from..].find("<img") {
		let start = from + found;
		let end = lower[start..].find('>').map_or(lower.len(), |offset| start + offset);
		if let Some(value) = attribute(&html[start..end], &lower[start..end], "src")
			&& !sources.contains(&value)
		{
			sources.push(value);
		}
		from = end;
	}
	sources
}

/// An attribute's raw value in a tag (`tag` and its lowercase copy `lower`).
fn attribute(tag: &str, lower: &str, name: &str) -> Option<String> {
	let mut from = 0;
	while let Some(found) = lower[from..].find(name) {
		let at = from + found;
		from = at + name.len();
		let before = lower[..at].chars().last();
		if !before.is_some_and(char::is_whitespace) {
			continue;
		}
		let rest = lower[from..].trim_start();
		if !rest.starts_with('=') {
			continue;
		}
		let value_start = tag.len() - rest[1..].trim_start().len();
		let value = &tag[value_start..];
		return Some(match value.chars().next() {
			Some(quote @ ('"' | '\'')) => value[1..].split(quote).next().unwrap_or_default().to_string(),
			_ => value.split(|c: char| c.is_whitespace() || c == '>').next().unwrap_or_default().to_string(),
		});
	}
	None
}

/// Decodes the entities a sanitizer leaves in a URL attribute.
pub fn decode_attribute(value: &str) -> String {
	value.replace("&quot;", "\"").replace("&#39;", "'").replace("&lt;", "<").replace("&gt;", ">").replace("&amp;", "&")
}

/// The remote (`http`/`https`) image sources of a message, raw.
pub fn remote_sources(html: &str) -> Vec<String> {
	image_sources(html)
		.into_iter()
		.filter(|source| {
			let lower = source.trim().to_ascii_lowercase();
			lower.starts_with("https://") || lower.starts_with("http://") || lower.starts_with("//")
		})
		.take(MAX_IMAGES_PER_MESSAGE)
		.collect()
}

/// The Content-IDs a message's images name (`cid:` sources), raw source and the id without the scheme.
pub fn cid_sources(html: &str) -> Vec<(String, String)> {
	image_sources(html)
		.into_iter()
		.filter_map(|source| {
			let trimmed = source.trim();
			let id = trimmed.get(..4).filter(|scheme| scheme.eq_ignore_ascii_case("cid:")).map(|_| &trimmed[4..])?;
			Some((source.clone(), decode_attribute(id).trim_matches(['<', '>']).to_string()))
		})
		.take(MAX_IMAGES_PER_MESSAGE)
		.collect()
}

/// Whether a message shows remote images (the reader offers to load them).
pub fn has_remote_images(html: &str) -> bool {
	!remote_sources(html).is_empty()
}

/// The image types the reader shows.
const IMAGE_TYPES: &[&str] =
	&["image/png", "image/jpeg", "image/jpg", "image/gif", "image/webp", "image/avif", "image/bmp", "image/svg+xml"];

/// The image type a `Content-Type` names (lowercase, without parameters), or None when the reader does not show it.
pub fn image_type(content_type: &str) -> Option<&'static str> {
	let kind = content_type.split(';').next().unwrap_or_default().trim().to_ascii_lowercase();
	IMAGE_TYPES.iter().copied().find(|allowed| *allowed == kind)
}

/// A `data:` URI for image bytes, or None when they are not an image the reader shows or are too large.
pub fn data_uri(bytes: &[u8], content_type: &str) -> Option<String> {
	let kind = image_type(content_type)?;
	if bytes.is_empty() || bytes.len() > MAX_IMAGE_BYTES {
		return None;
	}
	Some(format!("data:{kind};base64,{}", base64::engine::general_purpose::STANDARD.encode(bytes)))
}

/// The proxy URL that fetches a message's remote image for an app token.
pub fn proxy_url(server: &str, message_id: &str, source: &str) -> String {
	let decoded = decode_attribute(source.trim());
	let absolute = if decoded.starts_with("//") { format!("https:{decoded}") } else { decoded };
	let mut url = url::Url::parse(&format!("{server}/api/remote-images")).expect("the server origin is a URL");
	url.query_pairs_mut().append_pair("message", message_id).append_pair("url", &absolute);
	url.into()
}

/// Replaces `<img>` sources found in `images` (raw source → data URI) and leaves every other byte as it was.
pub fn inline_images(html: &str, images: &HashMap<String, String>) -> String {
	if images.is_empty() {
		return html.to_string();
	}
	let lower = html.to_ascii_lowercase();
	let mut out = String::with_capacity(html.len() + images.values().map(String::len).sum::<usize>());
	let mut copied = 0;
	let mut from = 0;
	while let Some(found) = lower[from..].find("<img") {
		let start = from + found;
		let end = lower[start..].find('>').map_or(lower.len(), |offset| start + offset);
		if let Some(source) = attribute(&html[start..end], &lower[start..end], "src")
			&& let Some(uri) = images.get(&source)
			&& let Some(offset) = html[start..end].find(source.as_str())
			&& !source.is_empty()
		{
			let at = start + offset;
			out.push_str(&html[copied..at]);
			out.push_str(uri);
			copied = at + source.len();
		}
		from = end;
	}
	out.push_str(&html[copied..]);
	out
}

#[cfg(test)]
mod tests {
	use super::*;

	const HTML: &str = "<p>Hi</p><IMG alt=x SRC=\"https://cdn.example/a.png?x=1&amp;y=2\"><img src='cid:logo@x'>\
		<img data-src=\"no\" src=https://cdn.example/b.gif><img src=\"https://cdn.example/a.png?x=1&amp;y=2\"><img alt=\"src\">";

	#[test]
	fn sources_are_found_in_every_quoting() {
		assert_eq!(
			image_sources(HTML),
			vec!["https://cdn.example/a.png?x=1&amp;y=2", "cid:logo@x", "https://cdn.example/b.gif"]
		);
		assert_eq!(remote_sources(HTML).len(), 2);
		assert_eq!(cid_sources(HTML), vec![("cid:logo@x".to_string(), "logo@x".to_string())]);
		assert!(has_remote_images(HTML));
		assert!(!has_remote_images("<img src=\"data:image/png;base64,AA\">"));
	}

	#[test]
	fn the_proxy_url_carries_the_decoded_source() {
		let url = proxy_url("https://mail.kite.example", "msg-1", "https://cdn.example/a.png?x=1&amp;y=2");
		assert_eq!(
			url,
			"https://mail.kite.example/api/remote-images?message=msg-1&url=https%3A%2F%2Fcdn.example%2Fa.png%3Fx%3D1%26y%3D2"
		);
	}

	#[test]
	fn inlining_replaces_only_known_sources() {
		let images = HashMap::from([
			("https://cdn.example/a.png?x=1&amp;y=2".to_string(), "data:image/png;base64,AA".to_string()),
			("cid:logo@x".to_string(), "data:image/gif;base64,BB".to_string()),
		]);
		let out = inline_images(HTML, &images);
		assert_eq!(out.matches("data:image/png;base64,AA").count(), 2);
		assert!(out.contains("src='data:image/gif;base64,BB'"));
		assert!(out.contains("src=https://cdn.example/b.gif"), "not loaded, left as it was (the CSP blocks it)");
		assert!(out.starts_with("<p>Hi</p><IMG alt=x SRC=\""));
	}

	#[test]
	fn only_images_become_data_uris() {
		assert_eq!(data_uri(b"\x89PNG", "image/png").as_deref(), Some("data:image/png;base64,iVBORw=="));
		assert!(data_uri(b"<html>", "text/html").is_none());
		assert!(data_uri(&vec![0; MAX_IMAGE_BYTES + 1], "image/png").is_none());
	}
}
