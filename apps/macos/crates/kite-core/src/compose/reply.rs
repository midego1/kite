//! Replies and forwards, by the web's rules (`src/components/message-actions/utils.ts`): the subject, who it goes to,
//! the threading headers and the folded quote. The composer starts a draft with [`start`] from what the cache holds;
//! the sync task then reads the headers the cache does not keep (Message-ID, References, Cc) and fills them in with
//! [`resolve`] before the draft is first saved on Kite.

use std::collections::HashSet;

use serde_json::Value;

use super::{Draft, Kind, normalize, split_addresses, split_cached_addresses};
use crate::html::escape;

/// The message answered or forwarded, as the cache holds it.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Parent {
	/// Kite's id.
	pub id: String,
	/// The person sent it (it is in Sent): a reply goes to its recipients again.
	pub outbound: bool,
	/// `Name <address>` or the address.
	pub from: String,
	/// Comma-joined, as Kite stores them.
	pub to: String,
	pub subject: String,
	/// Unix seconds.
	pub sent_at: i64,
	/// The stored body: Kite's sanitized HTML, else the text. Never the preview: a body not fetched yet is empty.
	pub html: Option<String>,
	pub text: String,
	/// The sync engine has not fetched the body yet: an answer waits for it rather than quote nothing.
	pub pending: bool,
	/// Kite could not hand the body over yet and it is asked for again: a reply goes without its quote, but a forward
	/// waits, since it would carry nothing of the mail.
	pub later: bool,
}

/// The headers the cache does not keep, read from Kite before the first save.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct ParentHeaders {
	pub message_id: Option<String>,
	pub references: Vec<String>,
	/// Comma-joined.
	pub to: String,
	pub cc: String,
}

impl ParentHeaders {
	/// From an `Email/get` object with `messageId`, `references`, `to` and `cc`.
	pub fn parse(email: &Value) -> ParentHeaders {
		let ids = |name: &str| -> Vec<String> {
			email
				.get(name)
				.and_then(Value::as_array)
				.map(|list| list.iter().filter_map(Value::as_str).map(bare_id).filter(|id| !id.is_empty()).collect())
				.unwrap_or_default()
		};
		let list = |name: &str| -> String {
			let entries = email.get(name).and_then(Value::as_array).cloned().unwrap_or_default();
			let parts: Vec<String> = entries
				.iter()
				.filter_map(|entry| {
					let address = entry.get("email").and_then(Value::as_str)?.trim().to_string();
					let name = entry.get("name").and_then(Value::as_str).unwrap_or_default().trim().to_string();
					Some(super::Address { name, email: address }.display())
				})
				.collect();
			parts.join(", ")
		};
		ParentHeaders {
			message_id: ids("messageId").into_iter().next(),
			references: ids("references"),
			to: list("to"),
			cc: list("cc"),
		}
	}
}

/// The properties [`ParentHeaders::parse`] reads.
pub const HEADER_PROPERTIES: [&str; 5] = ["id", "messageId", "references", "to", "cc"];

fn bare_id(id: &str) -> String {
	id.trim().trim_start_matches('<').trim_end_matches('>').trim().to_string()
}

/// `Re: …` (`buildReplySubject`): kept when it already starts with `Re:`.
pub fn reply_subject(subject: &str) -> String {
	let trimmed = subject.trim();
	if trimmed.is_empty() {
		"Re:".into()
	} else if starts_with_ignoring_case(trimmed, "re:") {
		trimmed.into()
	} else {
		format!("Re: {trimmed}")
	}
}

/// `Fwd: …` (`buildForwardSubject`): kept when it already starts with `Fwd:` or `Fw:`.
pub fn forward_subject(subject: &str) -> String {
	let trimmed = subject.trim();
	if trimmed.is_empty() {
		"Fwd:".into()
	} else if starts_with_ignoring_case(trimmed, "fwd:") || starts_with_ignoring_case(trimmed, "fw:") {
		trimmed.into()
	} else {
		format!("Fwd: {trimmed}")
	}
}

fn starts_with_ignoring_case(text: &str, prefix: &str) -> bool {
	text.get(..prefix.len()).is_some_and(|start| start.eq_ignore_ascii_case(prefix))
}

/// Who a reply goes to (`getReplyRecipients`): a reply answers the sender, reply all also keeps everyone else on To
/// and Cc, minus the mailbox's own addresses. The sender of received mail stays even when it is an own address (mail
/// from one alias to another). A reply to a sent message goes to its recipients again.
pub fn recipients(parent: &Parent, cc: &str, own: &[String], all: bool) -> (Vec<String>, Vec<String>) {
	let own: HashSet<String> = own.iter().map(|address| normalize(address)).collect();
	let mut seen = HashSet::new();
	let mut unique = |entries: Vec<String>, exclude_own: bool| -> Vec<String> {
		entries
			.into_iter()
			.filter(|entry| {
				let key = normalize(entry);
				!key.is_empty() && !(exclude_own && own.contains(&key)) && seen.insert(key)
			})
			.collect()
	};
	if parent.outbound {
		let to = unique(split_cached_addresses(&parent.to), true);
		let cc = if all { unique(split_addresses(cc), true) } else { Vec::new() };
		return (to, cc);
	}
	let to = unique(vec![parent.from.clone()], false);
	if !all {
		return (to, Vec::new());
	}
	let mut others = split_cached_addresses(&parent.to);
	others.extend(split_addresses(cc));
	let cc = unique(others, true);
	(to, cc)
}

/// The threading headers (`getReplyThreading`): In-Reply-To is the parent's Message-ID, References its chain with
/// the parent added last. Ids without angle brackets.
pub fn threading(message_id: Option<&str>, references: &[String]) -> (Option<String>, Vec<String>) {
	let parent = message_id.map(bare_id).filter(|id| !id.is_empty());
	let mut chain: Vec<String> = references.iter().map(|id| bare_id(id)).filter(|id| !id.is_empty()).collect();
	if let Some(parent) = &parent
		&& !chain.contains(parent)
	{
		chain.push(parent.clone());
	}
	(parent, chain)
}

const QUOTE_OPEN: &str = r#"<div class="kite-quote" data-kite-quote="1">"#;
const QUOTE_STYLE: &str = "margin:0 0 0 0;border-left:1px solid #ccc;padding-left:1ex;opacity:0.6";

/// Folded content (`wrapQuotedHtml`): the composer and the reader fold what is inside.
pub fn wrap_quoted(inner: &str) -> String {
	format!("{QUOTE_OPEN}{inner}</div>")
}

/// Splits an HTML body into what was written and the folded quote's inside (`splitQuotedHtml`).
pub fn split_quoted(html: &str) -> (&str, Option<&str>) {
	const LEGACY: &str = r#"<div class="mailflare-quote" data-mailflare-quote="1">"#;
	let found = [QUOTE_OPEN, LEGACY]
		.iter()
		.filter_map(|open| html.find(open).map(|index| (index, open.len())))
		.min_by_key(|(index, _)| *index);
	let Some((index, length)) = found else { return (html, None) };
	let inner = &html[index + length..];
	let inner = inner.trim_end();
	let inner = inner.strip_suffix("</div>").unwrap_or(inner);
	(&html[..index], Some(inner))
}

/// Plain text as HTML (`textToHtml`): escaped, its line breaks kept.
pub fn text_to_html(text: &str) -> String {
	let text = text.replace("\r\n", "\n").replace('\r', "\n");
	if text.is_empty() {
		return String::new();
	}
	format!("<div>{}</div>", escape(&text).replace('\n', "<br>"))
}

fn original_html(parent: &Parent) -> String {
	match parent.html.as_deref().filter(|html| !html.trim().is_empty()) {
		Some(html) => html.to_string(),
		None => text_to_html(&parent.text),
	}
}

/// The quote under a reply (`buildReplyQuoteHtml`): "On <date>, <sender> wrote:", then the original. None when the
/// original has nothing to quote.
pub fn quote_html(parent: &Parent) -> Option<String> {
	let original = original_html(parent);
	if original.is_empty() {
		return None;
	}
	let when = if parent.sent_at > 0 { crate::dates::quote_date(parent.sent_at) } else { "an earlier date".into() };
	Some(wrap_quoted(&format!(
		r#"<div style="margin-top:1.4em">On {}, {} wrote:</div><blockquote style="{QUOTE_STYLE}">{original}</blockquote>"#,
		escape(&when),
		escape(&parent.from),
	)))
}

/// The forwarded message under a forward (`buildForwardHtml`): the header block mail clients put above it, then the
/// original.
pub fn forward_html(parent: &Parent, cc: &str) -> String {
	let mut lines = vec![
		format!("From: {}", parent.from),
		format!("Date: {}", crate::dates::quote_date(parent.sent_at)),
		format!("Subject: {}", if parent.subject.is_empty() { "(no subject)" } else { &parent.subject }),
		format!("To: {}", parent.to),
	];
	if !cc.is_empty() {
		lines.push(format!("Cc: {cc}"));
	}
	let lines: Vec<String> = lines.iter().map(|line| escape(line)).collect();
	let header = format!("<div>---------- Forwarded message ---------<br>{}</div><br>", lines.join("<br>"));
	wrap_quoted(&format!("{header}{}", original_html(parent)))
}

/// Which address a reply is sent from: one Kite lets the draft's mailbox send as. A reply to a message the mailbox
/// sent goes from the address that message went from (it was sent from this mailbox); any other from the mailbox's
/// own address. (The web's `getOwnAddressForMessage` picks the own address the message came to, from a list that
/// knows each mailbox's aliases; the cache knows only each mailbox's address, and another mailbox's address is one
/// Kite refuses for this one, so it is never chosen here.)
pub fn reply_from(parent: &Parent, mailbox_address: &str) -> String {
	if parent.outbound && !super::address_of(&parent.from).is_empty() {
		return parent.from.clone();
	}
	mailbox_address.to_string()
}

/// A reply or forward as the composer opens it, from what the cache holds: the headers it does not hold are read
/// before the first save ([`resolve`]), and a reply all's Cc filled in then.
pub fn start(kind: Kind, parent: &Parent, own: &[String], mailbox_id: &str, from: &str, now_ms: i64) -> Draft {
	let from = reply_from(parent, from);
	let mut draft = Draft::new(mailbox_id, &from, now_ms);
	draft.kind = kind;
	draft.parent_id = Some(parent.id.clone());
	draft.resolved = false;
	// Something to keep from the start (its recipients, subject and quote): counted as a change, so it is saved to
	// Drafts even when the composer closes before anything is typed. An empty new message is not.
	draft.revision = 1;
	match kind {
		Kind::Forward => {
			draft.subject = forward_subject(&parent.subject);
			draft.html = format!("<div><br></div>{}", forward_html(parent, ""));
		}
		Kind::Reply | Kind::ReplyAll | Kind::New => {
			let (to, cc) = recipients(parent, "", own, kind == Kind::ReplyAll);
			draft.to = to.join(", ");
			draft.cc = cc.join(", ");
			draft.subject = reply_subject(&parent.subject);
			draft.html = format!("<div><br></div>{}", quote_html(parent).unwrap_or_default());
		}
	}
	draft
}

/// A reply all's Cc once the parent's headers are read: `cc` replaces `opened`, the Cc the composer opened with.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct AutoCc {
	pub cc: String,
	pub opened: String,
}

/// What the parent's headers change in a reply or forward: its threading headers, and for a reply all whose Cc the
/// person has not touched, everyone else on the parent's Cc. Returns that Cc, with the one it replaces, when it
/// differs. `parent` is the message as the cache holds it, which the draft started from.
pub fn resolve(draft: &mut Draft, parent: &Parent, headers: &ParentHeaders, own: &[String]) -> Option<AutoCc> {
	let (in_reply_to, references) = threading(headers.message_id.as_deref(), &headers.references);
	if draft.kind == Kind::Forward {
		draft.in_reply_to = None;
	} else {
		draft.in_reply_to = in_reply_to;
	}
	draft.references = references;
	draft.resolved = true;
	if draft.kind != Kind::ReplyAll {
		return None;
	}
	// The Cc as [`start`] made it, from the cache's copy of the parent: the read headers may spell the same people
	// otherwise ("Doe, Ann" quoted), which is no change of the person's.
	let opened = recipients(parent, "", own, true).1.join(", ");
	let fetched =
		Parent { to: if headers.to.is_empty() { parent.to.clone() } else { headers.to.clone() }, ..parent.clone() };
	let cc = recipients(&fetched, &headers.cc, own, true).1.join(", ");
	// Only a Cc as the composer opened it: one the person changed is theirs.
	(draft.cc == opened && cc != opened).then(|| {
		draft.cc = cc.clone();
		AutoCc { cc, opened }
	})
}

/// The message `id` as the cache holds it, with the Kite mailbox it is in (id and address).
pub fn load_parent(conn: &rusqlite::Connection, id: &str) -> rusqlite::Result<Option<(Parent, String, String)>> {
	use rusqlite::OptionalExtension as _;
	conn.query_row(
		"SELECT m.id, m.direction, m.from_name, m.from_addr, m.to_addr, m.subject, m.received_at, b.html,
		        CASE WHEN m.body_state IN (2, 3) THEN '' ELSE coalesce(b.text, '') END, x.id, x.address, m.body_state = 0,
		        m.body_state = 3
		 FROM message m JOIN mailbox x ON x.key = m.mailbox_key LEFT JOIN body b ON b.message_key = m.key
		 WHERE m.id = ?1",
		[id],
		|row| {
			let name: String = row.get(2)?;
			let address: String = row.get(3)?;
			let from = super::Address { name: name.trim().to_string(), email: address.trim().to_string() };
			let parent = Parent {
				id: row.get(0)?,
				outbound: row.get::<_, String>(1)? == "outbound",
				from: if from.email.is_empty() { from.name.clone() } else { from.display() },
				to: row.get(4)?,
				subject: row.get(5)?,
				sent_at: row.get(6)?,
				html: row.get(7)?,
				text: row.get(8)?,
				pending: row.get(11)?,
				later: row.get(12)?,
			};
			Ok((parent, row.get(9)?, row.get(10)?))
		},
	)
	.optional()
}

/// Every address of the person's Kite mailboxes (what a reply all leaves out).
pub fn own_addresses(conn: &rusqlite::Connection) -> rusqlite::Result<Vec<String>> {
	let mut statement = conn.prepare_cached("SELECT address FROM mailbox ORDER BY position")?;
	let rows = statement.query_map([], |row| row.get(0))?;
	rows.collect()
}

#[cfg(test)]
mod tests {
	use serde_json::json;

	use super::*;

	fn received() -> Parent {
		Parent {
			id: "msg-1".into(),
			outbound: false,
			from: "Sam <sam@sender.test>".into(),
			to: "Owner <owner@example.com>, ann@other.test".into(),
			subject: "Plans".into(),
			sent_at: 1_797_327_000,
			html: Some("<p>Shall we <b>meet</b>?</p>".into()),
			text: "Shall we meet?".into(),
			pending: false,
			later: false,
		}
	}

	fn comma_opened(parent: &Parent) -> String {
		recipients(parent, "", &own(), true).1.join(", ")
	}

	fn own() -> Vec<String> {
		vec!["owner@example.com".into(), "sales@example.com".into()]
	}

	#[test]
	fn subjects_follow_the_web() {
		assert_eq!(reply_subject("Plans"), "Re: Plans");
		assert_eq!(reply_subject("RE: Plans"), "RE: Plans");
		assert_eq!(reply_subject("  "), "Re:");
		assert_eq!(forward_subject("Plans"), "Fwd: Plans");
		assert_eq!(forward_subject("fw: Plans"), "fw: Plans");
		assert_eq!(forward_subject(""), "Fwd:");
		assert_eq!(reply_subject("Réunion"), "Re: Réunion", "a subject starting with a wide letter");
	}

	#[test]
	fn a_reply_answers_the_sender_and_reply_all_everyone_else_but_the_person() {
		let parent = received();
		assert_eq!(recipients(&parent, "", &own(), false), (vec!["Sam <sam@sender.test>".into()], vec![]));
		let (to, cc) = recipients(&parent, "Bo <bo@x.test>, SAM@sender.test, sales@example.com", &own(), true);
		assert_eq!(to, ["Sam <sam@sender.test>"]);
		assert_eq!(cc, ["ann@other.test", "Bo <bo@x.test>"], "own addresses and the sender are left out, once each");
		// Mail from one own address to another: the sender stays, or the reply would go nowhere.
		let alias = Parent { from: "sales@example.com".into(), ..received() };
		assert_eq!(recipients(&alias, "", &own(), false).0, ["sales@example.com"]);
	}

	#[test]
	fn a_reply_to_a_sent_message_goes_to_its_recipients_again() {
		let sent = Parent {
			outbound: true,
			from: "owner@example.com".into(),
			to: "a@x.test, owner@example.com".into(),
			..received()
		};
		assert_eq!(recipients(&sent, "b@x.test", &own(), false), (vec!["a@x.test".into()], vec![]));
		assert_eq!(
			recipients(&sent, "b@x.test, a@x.test", &own(), true),
			(vec!["a@x.test".into()], vec!["b@x.test".into()])
		);
		let named = Parent { to: "Doe, Ann <ann@x.test>".into(), ..sent };
		assert_eq!(
			recipients(&named, "", &own(), false).0,
			[r#""Doe, Ann" <ann@x.test>"#],
			"a name with a comma stays one recipient"
		);
	}

	#[test]
	fn threading_appends_the_parent_once_and_drops_angle_brackets() {
		let chain = vec!["<root@x>".to_string(), "mid@x".to_string()];
		assert_eq!(
			threading(Some("<p@x>"), &chain),
			(Some("p@x".into()), vec!["root@x".into(), "mid@x".into(), "p@x".into()])
		);
		assert_eq!(threading(Some("mid@x"), &chain), (Some("mid@x".into()), vec!["root@x".into(), "mid@x".into()]));
		assert_eq!(threading(None, &[]), (None, vec![]));
	}

	#[test]
	fn the_quote_names_the_sender_and_folds_the_original() {
		let quote = quote_html(&received()).unwrap();
		assert!(quote.starts_with(QUOTE_OPEN), "{quote}");
		assert!(quote.contains("Sam &lt;sam@sender.test&gt; wrote:</div>"), "{quote}");
		assert!(quote.contains("<blockquote style=\"margin:0 0 0 0;border-left:1px solid #ccc;padding-left:1ex;opacity:0.6\"><p>Shall we <b>meet</b>?</p></blockquote>"));
		let plain = Parent { html: None, text: "a < b\nnext".into(), sent_at: 0, ..received() };
		let quote = quote_html(&plain).unwrap();
		assert!(quote.contains("On an earlier date,"));
		assert!(quote.contains("<div>a &lt; b<br>next</div>"));
		assert_eq!(quote_html(&Parent { html: None, text: String::new(), ..received() }), None);
		let wrapped = format!("<p>Hi</p>{}", wrap_quoted("<p>old</p>"));
		let (written, quoted) = split_quoted(&wrapped);
		assert_eq!((written, quoted), ("<p>Hi</p>", Some("<p>old</p>")));
		assert_eq!(split_quoted("<p>Hi</p>"), ("<p>Hi</p>", None));
	}

	#[test]
	fn a_forward_carries_the_header_block_and_the_original() {
		let html = forward_html(&received(), "c@x.test");
		assert!(html.starts_with(QUOTE_OPEN));
		assert!(html.contains("---------- Forwarded message ---------<br>From: Sam &lt;sam@sender.test&gt;<br>Date: "));
		assert!(html.contains(
			"<br>Subject: Plans<br>To: Owner &lt;owner@example.com&gt;, ann@other.test<br>Cc: c@x.test</div><br><p>Shall we"
		));
		assert!(forward_html(&Parent { subject: String::new(), ..received() }, "").contains("Subject: (no subject)"));
	}

	#[test]
	fn a_reply_starts_from_an_address_of_its_mailbox_and_waits_for_its_headers() {
		// Sent to another of the person's mailboxes too: that address is not one this mailbox may send as.
		let parent = Parent { to: "sales@example.com".into(), ..received() };
		let draft = start(Kind::Reply, &parent, &own(), "m1", "owner@example.com", 7);
		assert_eq!(draft.from, "owner@example.com");
		let sent = Parent { outbound: true, from: "Sales <sales@example.com>".into(), ..received() };
		assert_eq!(
			start(Kind::Reply, &sent, &own(), "m1", "owner@example.com", 7).from,
			"Sales <sales@example.com>",
			"a reply to a sent message goes from the address it went from"
		);
		assert_eq!(draft.to, "Sam <sam@sender.test>");
		assert_eq!(draft.subject, "Re: Plans");
		assert!(draft.html.starts_with("<div><br></div><div class=\"kite-quote\""));
		assert_eq!((draft.kind, draft.parent_id.as_deref(), draft.resolved), (Kind::Reply, Some("msg-1"), false));
		// What it starts with is a change: closed untouched, it is still saved to Drafts.
		assert_eq!((draft.revision, draft.unsaved()), (1, true));
		let forward = start(Kind::Forward, &received(), &own(), "m1", "owner@example.com", 7);
		assert_eq!((forward.to.as_str(), forward.subject.as_str()), ("", "Fwd: Plans"));
		assert!(forward.html.contains("Forwarded message"));
	}

	#[test]
	fn resolving_sets_the_threading_and_a_reply_alls_untouched_cc() {
		let headers = ParentHeaders::parse(&json!({
			"id": "msg-1",
			"messageId": ["p@sender.test"],
			"references": ["<root@sender.test>"],
			"to": [{ "name": "Owner", "email": "owner@example.com" }, { "name": null, "email": "ann@other.test" }],
			"cc": [{ "name": "Bo", "email": "bo@x.test" }],
		}));
		assert_eq!(headers.message_id.as_deref(), Some("p@sender.test"));
		assert_eq!(headers.to, "Owner <owner@example.com>, ann@other.test");
		let mut all = start(Kind::ReplyAll, &received(), &own(), "m1", "owner@example.com", 7);
		assert_eq!(all.cc, "ann@other.test");
		assert_eq!(
			resolve(&mut all, &received(), &headers, &own()),
			Some(AutoCc { cc: "ann@other.test, Bo <bo@x.test>".into(), opened: "ann@other.test".into() })
		);
		assert_eq!((all.in_reply_to.as_deref(), all.resolved), (Some("p@sender.test"), true));
		assert_eq!(all.references, ["root@sender.test", "p@sender.test"]);
		// A Cc the person changed is theirs.
		let mut edited = start(Kind::ReplyAll, &received(), &own(), "m1", "owner@example.com", 7);
		edited.cc = "me@else.test".into();
		assert_eq!(resolve(&mut edited, &received(), &headers, &own()), None);
		assert_eq!(edited.cc, "me@else.test");
		// The read headers spell a name with a comma quoted; the cache does not. That is no change of the person's.
		let cached = Parent { to: "Owner <owner@example.com>, Doe, Ann <ann@other.test>".into(), ..received() };
		let quoted = ParentHeaders::parse(&json!({
			"to": [{ "name": "Owner", "email": "owner@example.com" }, { "name": "Doe, Ann", "email": "ann@other.test" }],
			"cc": [{ "name": "Bo", "email": "bo@x.test" }],
		}));
		let mut comma = start(Kind::ReplyAll, &cached, &own(), "m1", "owner@example.com", 7);
		let auto = resolve(&mut comma, &cached, &quoted, &own()).expect("the parent's Cc is added");
		assert_eq!(auto.opened, comma_opened(&cached));
		assert!(auto.cc.ends_with("Bo <bo@x.test>"), "{}", auto.cc);
		// A forward references the original but answers nothing.
		let mut forward = start(Kind::Forward, &received(), &own(), "m1", "owner@example.com", 7);
		assert_eq!(resolve(&mut forward, &received(), &headers, &own()), None);
		assert_eq!((forward.in_reply_to, forward.references.len()), (None, 2));
	}
}
