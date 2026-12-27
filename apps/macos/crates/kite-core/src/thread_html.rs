//! The HTML document the reader loads into its WKWebView: earlier messages folded in `<details>`, the newest open,
//! bodies inserted as stored (Kite sanitizes HTML before it stores it), plain text escaped, and a
//! Content-Security-Policy that refuses every remote load, every form submission and any `<base>` that would point
//! relative URLs elsewhere. Links stay clickable: the reader's navigation policy cancels every navigation but the
//! document's own load and hands a clicked link to the browser (`kite_mac::webview`). Images reach the document only
//! as `data:` URIs ([`crate::images`]). Ported from the GPUI spike, which ported it from the Swift spike.

use crate::dates;
use crate::html::escape;
use crate::models::MessageDetail;

pub const CSP: &str =
	"default-src 'none'; img-src data:; style-src 'unsafe-inline'; font-src data:; form-action 'none'; base-uri 'none'";

pub fn head() -> String {
	format!(
		"<!doctype html><html><head><meta charset=\"utf-8\">\n\
		<meta http-equiv=\"Content-Security-Policy\" content=\"{CSP}\">\n\
		<meta name=\"color-scheme\" content=\"light\">\n\
		<style>\n\
		body{{margin:0;padding:8px 28px 40px;font:15px/1.55 -apple-system,system-ui,sans-serif;color:#1c2147;background:#fbfbfe}}\n\
		details,article{{border-bottom:1px solid rgba(40,50,110,.1);padding:12px 0}}\n\
		summary{{cursor:default;list-style:none;display:flex;gap:12px;color:#3d4470;font-size:13.5px}}\n\
		summary::-webkit-details-marker{{display:none}}\n\
		summary b{{color:#1c2147;min-width:9em}}\n\
		summary span{{flex:1;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}}\n\
		dl{{display:grid;grid-template-columns:3.5em 1fr;gap:2px 8px;margin:0 0 14px;font-size:13px;color:#3d4470}}\n\
		dt{{font-weight:600}}dd{{margin:0}}\n\
		.body{{max-width:46em;overflow-x:auto}}\n\
		.plain{{white-space:pre-wrap}}\n\
		img{{max-width:100%;height:auto}}\n\
		a{{color:#3651c9}}\n\
		.unverified{{flex:none;align-self:center;font-size:11.5px;font-weight:600;line-height:18px;padding:0 6px;border-radius:5px;background:#feedc9;color:#804d0c}}\n\
		</style></head><body>\n"
	)
}

pub fn blank() -> String {
	head() + "</body></html>"
}

fn time_of_day(timestamp: i64) -> String {
	dates::list_date(timestamp, timestamp)
}

/// The pill beside the sender of an earlier message Kite could not fully verify (the web's `SenderAuthBadge`); the
/// open message says it in the reader's notice instead. An image to assistive technology, named in full.
fn unverified_pill(message: &MessageDetail) -> String {
	use crate::sender_warning::{BADGE, BADGE_LABEL};
	if message.sender_warning.is_none() {
		return String::new();
	}
	format!(
		"<span class=\"unverified\" role=\"img\" aria-label=\"{BADGE_LABEL}\" title=\"{BADGE_LABEL}\">{BADGE}</span>"
	)
}

pub fn document(messages: &[MessageDetail]) -> String {
	document_with_images(messages, &std::collections::HashMap::new())
}

/// The document with the images found so far inlined (`src` as written in the stored HTML → a `data:` URI).
pub fn document_with_images(messages: &[MessageDetail], images: &std::collections::HashMap<String, String>) -> String {
	let mut html = head();
	html.reserve(messages.iter().map(|m| m.html.as_ref().map_or(m.text.len(), String::len) + 600).sum::<usize>());
	for (index, message) in messages.iter().enumerate() {
		let is_last = index == messages.len() - 1;
		let body = match &message.html {
			Some(stored) => crate::images::inline_images(stored, images),
			None => format!("<div class=\"plain\">{}</div>", escape(&message.text)),
		};
		let pill = if is_last { String::new() } else { unverified_pill(message) };
		let section = format!(
			"<dl><dt>From</dt><dd>{} &lt;{}&gt; {pill}</dd><dt>To</dt><dd>{}</dd><dt>Date</dt><dd>{}</dd></dl><div class=\"body\">{body}</div>",
			escape(&message.from_name),
			escape(&message.from_addr),
			escape(&message.to_addr),
			escape(&dates::full_date(message.received_at))
		);
		if is_last {
			html += &format!("<article>{section}</article>");
		} else {
			let preview: String = message.text.replace('\n', " ").chars().take(140).collect();
			html += &format!(
				"<details><summary><b>{}</b>{pill}<span>{}</span><time>{}</time></summary>{section}</details>",
				escape(&message.from_name),
				escape(&preview),
				escape(&time_of_day(message.received_at))
			);
		}
	}
	html + "</body></html>"
}

#[cfg(test)]
mod tests {
	use super::*;

	fn message(id: i64, html: Option<&str>, text: &str) -> MessageDetail {
		MessageDetail {
			key: id,
			id: format!("m{id}"),
			thread_id: "<t1@example.com>".into(),
			mailbox_key: 1,
			from_name: "Ada <script>".into(),
			from_addr: "ada@example.net".into(),
			to_addr: "me@example.com".into(),
			subject: "Hello".into(),
			received_at: 1_765_000_000 + id,
			read: true,
			html: html.map(String::from),
			text: text.into(),
			body_fetched: true,
			body_later: false,
			sender_warning: None,
		}
	}

	#[test]
	fn earlier_messages_kite_could_not_verify_carry_the_pill() {
		let warning = crate::sender_warning::SenderWarning::parse(&serde_json::json!({ "concerns": ["spf_failed"] }));
		let flagged = |id| MessageDetail { sender_warning: warning.clone(), ..message(id, None, "text") };
		let html = document(&[flagged(1), message(2, None, "clean"), flagged(3)]);
		let summary = &html[html.find("<summary>").unwrap()..html.find("</summary>").unwrap()];
		assert!(summary.contains("Unverified sender"), "beside the folded message's sender");
		assert!(summary.contains("aria-label=\"This message didn't fully pass sender authentication checks.\""));
		assert_eq!(html.matches("class=\"unverified\"").count(), 2, "the first message, folded and opened");
		let open = &html[html.find("<article>").unwrap()..];
		assert!(!open.contains("Unverified sender"), "the open message says it in the reader's notice");
	}

	#[test]
	fn every_document_refuses_remote_loads() {
		assert!(blank().contains(CSP));
		for directive in ["default-src 'none'", "form-action 'none'", "base-uri 'none'"] {
			assert!(CSP.contains(directive), "{directive}");
		}
		let html = document(&[message(1, None, "first <b>"), message(2, Some("<p>stored</p>"), "stored")]);
		assert!(html.contains(CSP));
		assert!(html.contains("<details>") && html.contains("<article>"));
		assert!(html.contains("first &lt;b&gt;"), "plain text is escaped");
		assert!(html.contains("Ada &lt;script&gt;"), "headers are escaped");
		assert!(html.contains("<p>stored</p>"), "stored HTML is inserted as Kite sanitized it");
	}
}
