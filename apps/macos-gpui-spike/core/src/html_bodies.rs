//! Synthetic HTML bodies, the same markup as the Swift spike's `HTMLBodies.swift` (table layouts with inline styles,
//! remote images and tracking pixels the reader must block, buttons, quoted replies), stored as Kite stores HTML:
//! already sanitized, no scripts. Random calls happen in the same order as in Swift.

use crate::corpus::{HEADLINES, SENTENCES};
use crate::random::SeededRandom;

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

fn paragraphs_html(text: &str, style: &str) -> String {
	text.split("\n\n").map(|part| format!("<p style=\"margin:0 0 12px;{style}\">{}</p>", escape(part))).collect()
}

pub fn personal(text: &str, quoted: &str, quoted_from: Option<&str>) -> String {
	let mut html = String::from(
		"<div dir=\"auto\" style=\"font-family:-apple-system,Helvetica,Arial,sans-serif;font-size:15px\">",
	);
	html += &paragraphs_html(text, "");
	if !quoted.is_empty() {
		html += &format!(
			"<div style=\"color:#6b6f85;margin-top:16px\">On a weekday, {} wrote:</div>",
			escape(quoted_from.unwrap_or("someone"))
		);
		html += "<blockquote style=\"margin:8px 0 0;padding-left:12px;border-left:3px solid #c9cce0;color:#4a4e66\">";
		html += &paragraphs_html(quoted, "");
		html += "</blockquote>";
	}
	html + "</div>"
}

pub fn support(text: &str, quoted: &str, ticket: &str) -> String {
	let mut html = String::from(
		"<table role=\"presentation\" width=\"100%\" style=\"font-family:Helvetica,Arial,sans-serif;font-size:14px\">",
	);
	html += &format!(
		"<tr><td style=\"padding:0 0 12px;color:#7a7f99;font-size:12px\">{} · reply above this line</td></tr>",
		escape(ticket)
	);
	html += &format!("<tr><td>{}</td></tr>", paragraphs_html(text, ""));
	if !quoted.is_empty() {
		html += "<tr><td><blockquote style=\"margin:12px 0 0;padding-left:12px;border-left:3px solid #d5d8ea\">";
		html += &(paragraphs_html(quoted, "color:#555a73") + "</blockquote></td></tr>");
	}
	html += "<tr><td style=\"padding-top:16px;color:#9a9eb5;font-size:11px\">Support · example.com · ";
	html += "<a href=\"https://help.example.com/tickets\">View the ticket</a></td></tr></table>";
	html
}

pub fn newsletter(random: &mut SeededRandom, id: i64, headline: &str, text: &str) -> String {
	let headline_html = escape(headline);
	let mut html = format!(
		"<table role=\"presentation\" width=\"100%\" cellpadding=\"0\" cellspacing=\"0\" style=\"background:#f4f5f8;font-family:Helvetica,Arial,sans-serif\">\n\
		<tr><td align=\"center\" style=\"padding:24px 0\">\n\
		<table role=\"presentation\" width=\"600\" cellpadding=\"0\" cellspacing=\"0\" style=\"background:#ffffff;border-radius:8px;overflow:hidden\">\n\
		<tr><td><img src=\"https://images.example.net/newsletter/{id}/hero.jpg\" width=\"600\" height=\"240\" alt=\"{headline_html}\" style=\"display:block;width:100%;height:auto\"></td></tr>\n\
		<tr><td style=\"padding:24px 32px;color:#22253a;font-size:16px;line-height:1.5\">\n\
		<h1 style=\"font-size:24px;line-height:1.25;margin:0 0 16px\">{headline_html}</h1>\n\
		{}",
		paragraphs_html(text, "")
	);
	let articles = random.int(3, 6);
	for article in 0..articles {
		let title = random.pick(HEADLINES);
		let first = random.pick(SENTENCES);
		let second = random.pick(SENTENCES);
		html += &format!(
			"<table role=\"presentation\" width=\"100%\" cellpadding=\"0\" cellspacing=\"0\" style=\"margin:20px 0;border-top:1px solid #e6e8f0\">\n\
			<tr><td width=\"140\" valign=\"top\" style=\"padding:16px 16px 0 0\"><img src=\"https://images.example.net/newsletter/{id}/article-{article}.jpg\" width=\"140\" height=\"96\" alt=\"\" style=\"display:block;border-radius:6px\"></td>\n\
			<td valign=\"top\" style=\"padding-top:16px\"><h2 style=\"font-size:18px;margin:0 0 6px;color:#22253a\">{}</h2>\n\
			<p style=\"margin:0 0 8px;color:#4a4e66;font-size:15px\">{} {}</p>\n\
			<a href=\"https://news.example.net/read/{id}/{article}\" style=\"color:#3341a8;font-weight:bold;text-decoration:none\">Read the story →</a></td></tr>\n\
			</table>",
			escape(title),
			escape(first),
			escape(second)
		);
	}
	html += &format!(
		"<p style=\"margin:24px 0\"><a href=\"https://news.example.net/read/{id}\" style=\"background:#3341a8;color:#ffffff;padding:12px 20px;border-radius:6px;text-decoration:none;display:inline-block\">Open in your browser</a></p>\n\
		</td></tr>\n\
		<tr><td style=\"padding:16px 32px 24px;font-size:12px;line-height:1.5;color:#7a7f99;background:#fafbfd\">\n\
		You receive this because you subscribed at example.net. <a href=\"https://news.example.net/unsubscribe/{id}\" style=\"color:#7a7f99\">Unsubscribe</a> · Example Street 1, 1000 AA Example City\n\
		</td></tr></table>\n\
		<img src=\"https://track.example.net/open/{id}.gif\" width=\"1\" height=\"1\" alt=\"\" style=\"display:block\">\n\
		</td></tr></table>"
	);
	html
}

fn euros(cents: i64) -> String {
	format!("€{},{:02}", cents / 100, cents % 100)
}

pub fn receipt(random: &mut SeededRandom, id: i64, shop: &str, text: &str) -> String {
	let mut rows = String::new();
	let mut total = 0;
	let lines = random.int(2, 10);
	for _ in 0..lines {
		let cents = random.int(199, 14999);
		total += cents;
		let item = random.pick(HEADLINES);
		rows += &format!(
			"<tr><td style=\"padding:8px 0;border-bottom:1px solid #eceef5\">{}</td>\n\
			<td align=\"right\" style=\"padding:8px 0;border-bottom:1px solid #eceef5;font-variant-numeric:tabular-nums\">{}</td></tr>",
			escape(item),
			euros(cents)
		);
	}
	format!(
		"<table role=\"presentation\" width=\"100%\" cellpadding=\"0\" cellspacing=\"0\" style=\"font-family:Helvetica,Arial,sans-serif;font-size:14px;color:#22253a\">\n\
		<tr><td style=\"padding:0 0 16px\"><img src=\"https://images.example.net/shops/logo-{}.png\" width=\"120\" height=\"32\" alt=\"Logo\"></td></tr>\n\
		<tr><td><h1 style=\"font-size:20px;margin:0 0 12px\">{}</h1>{}</td></tr>\n\
		<tr><td><table role=\"presentation\" width=\"100%\" cellpadding=\"0\" cellspacing=\"0\">{rows}\n\
		<tr><td style=\"padding:12px 0;font-weight:bold\">Total</td><td align=\"right\" style=\"padding:12px 0;font-weight:bold\">{}</td></tr>\n\
		</table></td></tr>\n\
		<tr><td style=\"padding-top:16px;font-size:12px;color:#7a7f99\">The PDF invoice is attached. Questions? Reply to this message.</td></tr>\n\
		</table>",
		id % 7,
		escape(shop),
		paragraphs_html(text, ""),
		euros(total)
	)
}

pub fn notification(text: &str, title: &str) -> String {
	let short: String = text.chars().take(400).collect();
	format!(
		"<div style=\"font-family:-apple-system,Helvetica,Arial,sans-serif;font-size:14px;color:#22253a;max-width:520px\">\n\
		<h2 style=\"font-size:18px;margin:0 0 12px\">{}</h2>\n\
		{}\n\
		<p><a href=\"https://app.example.com/notifications\" style=\"color:#3341a8\">Open settings</a></p>\n\
		<img src=\"https://track.example.com/pixel.gif\" width=\"1\" height=\"1\" alt=\"\">\n\
		</div>",
		escape(title),
		paragraphs_html(&short, "")
	)
}
