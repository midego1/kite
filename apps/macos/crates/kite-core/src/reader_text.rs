//! The reader's native rendering: stored HTML (or plain text) turned into a few kinds of text blocks that GPUI draws
//! directly, without a web engine. This is the "simplified" rendering the spike measures by default. It keeps
//! paragraphs, headings, quotes, table rows (cells joined on one line), list items and link text; images become a
//! placeholder line and are never fetched. It is not an HTML renderer: layout, colours, fonts, tables as grids and
//! inline images are lost. See the README for what the real app would do.

use crate::dates;
use crate::models::MessageDetail;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum BlockKind {
	Heading,
	Paragraph,
	/// A paragraph that holds only a link or button: drawn in the accent colour.
	Link,
	/// A placeholder for a blocked remote image (tracking pixels are dropped).
	Image,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Block {
	pub kind: BlockKind,
	pub text: String,
	/// Blockquote nesting (quoted replies).
	pub quote_depth: u8,
}

#[derive(Clone, Debug)]
pub struct ReaderMessage {
	/// The message's local key.
	pub key: i64,
	pub from_name: String,
	pub from_addr: String,
	pub to_addr: String,
	pub date: String,
	pub preview: String,
	pub blocks: Vec<Block>,
	pub was_html: bool,
}

/// The open conversation, ready to draw.
#[derive(Clone, Debug)]
pub struct ReaderDoc {
	/// The conversation's local key.
	pub conversation_key: i64,
	pub subject: String,
	pub messages: Vec<ReaderMessage>,
	pub remote_images_blocked: usize,
	/// Bytes of stored body read (HTML or text), for the log.
	pub body_bytes: usize,
}

pub fn build(conversation_key: i64, messages: &[MessageDetail]) -> ReaderDoc {
	let mut remote_images_blocked = 0;
	let mut body_bytes = 0;
	let mut out = Vec::with_capacity(messages.len());
	for message in messages {
		let (blocks, images) = match &message.html {
			Some(html) => {
				body_bytes += html.len();
				html_to_blocks(html)
			}
			None => {
				body_bytes += message.text.len();
				(text_to_blocks(&message.text), 0)
			}
		};
		remote_images_blocked += images;
		out.push(ReaderMessage {
			key: message.key,
			from_name: message.from_name.clone(),
			from_addr: message.from_addr.clone(),
			to_addr: message.to_addr.clone(),
			date: dates::full_date(message.received_at),
			preview: message.text.replace('\n', " ").chars().take(140).collect(),
			blocks,
			was_html: message.html.is_some(),
		});
	}
	ReaderDoc {
		conversation_key,
		subject: messages.last().map(|m| m.subject.clone()).unwrap_or_default(),
		messages: out,
		remote_images_blocked,
		body_bytes,
	}
}

pub fn text_to_blocks(text: &str) -> Vec<Block> {
	let mut blocks = Vec::new();
	for paragraph in text.split("\n\n") {
		let mut depth = 0u8;
		let mut lines = Vec::new();
		for line in paragraph.lines() {
			let mut rest = line;
			let mut level = 0u8;
			while let Some(stripped) = rest.strip_prefix('>') {
				level = level.saturating_add(1);
				rest = stripped.trim_start();
			}
			depth = depth.max(level);
			lines.push(rest);
		}
		let joined = lines.join("\n");
		if !joined.trim().is_empty() {
			blocks.push(Block { kind: BlockKind::Paragraph, text: joined, quote_depth: depth });
		}
	}
	blocks
}

fn decode_entity(entity: &str) -> Option<char> {
	match entity {
		"amp" => Some('&'),
		"lt" => Some('<'),
		"gt" => Some('>'),
		"quot" => Some('"'),
		"apos" | "#39" => Some('\''),
		"nbsp" => Some('\u{a0}'),
		"euro" => Some('€'),
		"middot" => Some('·'),
		"rarr" => Some('→'),
		_ => {
			let number = entity.strip_prefix('#')?;
			let code = match number.strip_prefix(['x', 'X']) {
				Some(hex) => u32::from_str_radix(hex, 16).ok()?,
				None => number.parse().ok()?,
			};
			char::from_u32(code)
		}
	}
}

fn attribute<'a>(tag: &'a str, name: &str) -> Option<&'a str> {
	let mut search = tag;
	while let Some(position) = search.find(name) {
		let before_ok = position == 0 || search.as_bytes()[position - 1].is_ascii_whitespace();
		let after = &search[position + name.len()..];
		if before_ok && let Some(after_eq) = after.trim_start().strip_prefix('=') {
			let value = after_eq.trim_start();
			if let Some(quoted) = value.strip_prefix('"') {
				return quoted.split('"').next();
			}
			if let Some(quoted) = value.strip_prefix('\'') {
				return quoted.split('\'').next();
			}
			return value.split(|c: char| c.is_whitespace() || c == '>').next();
		}
		search = &search[position + name.len()..];
	}
	None
}

struct Builder {
	blocks: Vec<Block>,
	current: String,
	quote_depth: u8,
	heading: bool,
	in_link: bool,
	link_only: bool,
	pending_space: bool,
	images: usize,
}

impl Builder {
	fn push_text(&mut self, text: &str) {
		for character in text.chars() {
			if character.is_whitespace() && character != '\u{a0}' {
				self.pending_space = !self.current.is_empty();
				continue;
			}
			if self.pending_space {
				self.current.push(' ');
				self.pending_space = false;
			}
			if !self.in_link {
				self.link_only = false;
			}
			self.current.push(character);
		}
	}

	fn separator(&mut self, separator: &str) {
		if !self.current.is_empty() && !self.current.ends_with(separator) {
			self.current.push_str(separator);
			self.pending_space = false;
		}
	}

	fn flush(&mut self) {
		let text = self.current.trim().replace('\u{a0}', " ");
		if !text.is_empty() {
			let kind = if self.heading {
				BlockKind::Heading
			} else if self.link_only {
				BlockKind::Link
			} else {
				BlockKind::Paragraph
			};
			self.blocks.push(Block { kind, text, quote_depth: self.quote_depth });
		}
		self.current.clear();
		self.pending_space = false;
		self.link_only = true;
	}
}

/// Returns the blocks and how many remote images were left out (tracking pixels count too).
pub fn html_to_blocks(html: &str) -> (Vec<Block>, usize) {
	let mut builder = Builder {
		blocks: Vec::new(),
		current: String::new(),
		quote_depth: 0,
		heading: false,
		in_link: false,
		link_only: true,
		pending_space: false,
		images: 0,
	};
	let mut rest = html;
	let mut skip_until: Option<&str> = None;
	while !rest.is_empty() {
		let Some(open) = rest.find('<') else {
			if skip_until.is_none() {
				push_decoded(&mut builder, rest);
			}
			break;
		};
		if skip_until.is_none() {
			push_decoded(&mut builder, &rest[..open]);
		}
		rest = &rest[open..];
		let Some(close) = rest.find('>') else { break };
		let tag = &rest[1..close];
		rest = &rest[close + 1..];
		if tag.starts_with('!') {
			continue;
		}
		let closing = tag.starts_with('/');
		let name_part = tag.trim_start_matches('/');
		let name_end = name_part.find(|c: char| c.is_whitespace() || c == '/').unwrap_or(name_part.len());
		let name = name_part[..name_end].to_ascii_lowercase();
		if let Some(until) = skip_until {
			if closing && name == until {
				skip_until = None;
			}
			continue;
		}
		match name.as_str() {
			"style" | "script" | "head" | "title" if !closing => {
				skip_until = Some(match name.as_str() {
					"style" => "style",
					"script" => "script",
					"head" => "head",
					_ => "title",
				});
			}
			"p" | "div" | "tr" | "table" | "li" | "ul" | "ol" | "section" | "article" | "center" | "dl" | "dt"
			| "dd" => builder.flush(),
			"br" => builder.flush(),
			"hr" => builder.flush(),
			"td" | "th" => {
				if closing {
					builder.separator("   ");
				}
			}
			"h1" | "h2" | "h3" | "h4" | "h5" | "h6" => {
				builder.flush();
				builder.heading = !closing;
			}
			"blockquote" => {
				builder.flush();
				builder.quote_depth =
					if closing { builder.quote_depth.saturating_sub(1) } else { builder.quote_depth.saturating_add(1) };
			}
			"a" => builder.in_link = !closing,
			"img" if !closing => {
				builder.images += 1;
				let pixel = attribute(tag, "width") == Some("1") || attribute(tag, "height") == Some("1");
				if !pixel {
					builder.flush();
					let alt = attribute(tag, "alt").unwrap_or("").trim();
					let text = if alt.is_empty() { "Image".to_string() } else { format!("Image: {}", decode(alt)) };
					builder.blocks.push(Block { kind: BlockKind::Image, text, quote_depth: builder.quote_depth });
				}
			}
			_ => {}
		}
	}
	builder.flush();
	let images = builder.images;
	(builder.blocks, images)
}

fn decode(text: &str) -> String {
	let mut builder = String::with_capacity(text.len());
	let mut rest = text;
	while let Some(amp) = rest.find('&') {
		builder.push_str(&rest[..amp]);
		let after = &rest[amp + 1..];
		match after.find(';') {
			Some(end) if end <= 10 => match decode_entity(&after[..end]) {
				Some(character) => {
					builder.push(character);
					rest = &after[end + 1..];
				}
				None => {
					builder.push('&');
					rest = after;
				}
			},
			_ => {
				builder.push('&');
				rest = after;
			}
		}
	}
	builder.push_str(rest);
	builder
}

fn push_decoded(builder: &mut Builder, text: &str) {
	if text.is_empty() {
		return;
	}
	if text.contains('&') {
		builder.push_text(&decode(text));
	} else {
		builder.push_text(text);
	}
}

#[cfg(test)]
mod tests {
	use super::*;

	#[test]
	fn keeps_structure_and_drops_markup() {
		let html = "<div><p style=\"x\">Hi &amp; welcome,</p><blockquote><p>Quoted</p></blockquote>\
			<table><tr><td>Book</td><td>€1,99</td></tr></table><h1>Title</h1>\
			<p><a href=\"https://x\">Open</a></p><img src=\"https://t/p.gif\" width=\"1\" height=\"1\" alt=\"\">\
			<img src=\"https://i/hero.jpg\" alt=\"Hero\"></div>";
		let (blocks, images) = html_to_blocks(html);
		assert_eq!(images, 2);
		let texts: Vec<(&str, BlockKind, u8)> =
			blocks.iter().map(|b| (b.text.as_str(), b.kind, b.quote_depth)).collect();
		assert_eq!(
			texts,
			vec![
				("Hi & welcome,", BlockKind::Paragraph, 0),
				("Quoted", BlockKind::Paragraph, 1),
				("Book   €1,99", BlockKind::Paragraph, 0),
				("Title", BlockKind::Heading, 0),
				("Open", BlockKind::Link, 0),
				("Image: Hero", BlockKind::Image, 0),
			]
		);
	}
}
