//! A small invented mailbox for the smoke run and `KITE_DEMO=1`: two Kite mailboxes with their folders, a few
//! conversations (one in HTML with a remote image, one in plain text, one unread thread of two), written through the
//! same apply path the sync engine uses, so what the app shows from it is what it would show from a server. Only
//! invented names and example.com/example.net addresses.

use std::collections::HashSet;

use crate::jmap::{EmailBody, EmailSummary, JmapMailbox};
use crate::store::{Result, Store};

fn mailbox(id: &str, name: &str, parent: Option<&str>, role: Option<&str>, unread: i64) -> JmapMailbox {
	JmapMailbox {
		id: id.into(),
		name: name.into(),
		parent_id: parent.map(String::from),
		role: role.map(String::from),
		sort_order: 0,
		total_emails: 0,
		unread_emails: unread,
		may_set_seen: true,
	}
}

struct Mail {
	id: &'static str,
	thread: &'static str,
	mailbox: &'static str,
	from: (&'static str, &'static str),
	subject: &'static str,
	ago: i64,
	seen: bool,
	text: &'static str,
	html: Option<&'static str>,
}

const MAIL: [Mail; 6] = [
	Mail {
		id: "demo-1",
		thread: "demo-t1",
		mailbox: "demo-a~inbox",
		from: ("Lena Marsh", "lena@example.net"),
		subject: "The launch plan",
		ago: 7_200,
		seen: false,
		text: "Shall we go through the plan on Tuesday? I have put the dates in the second section.",
		html: None,
	},
	Mail {
		id: "demo-2",
		thread: "demo-t1",
		mailbox: "demo-a~inbox",
		from: ("Lena Marsh", "lena@example.net"),
		subject: "Re: The launch plan",
		ago: 1_800,
		seen: false,
		text: "Here is the plan with the new dates.",
		html: Some(
			"<p>Here is the plan with the <b>new dates</b>.</p><p><img src=\"https://images.example.com/chart.png\" alt=\"Chart\"></p><p>See <a href=\"https://example.com/plan\">the plan</a>.</p>",
		),
	},
	Mail {
		id: "demo-3",
		thread: "demo-t2",
		mailbox: "demo-a~inbox",
		from: ("Omar Diaz", "omar@example.org"),
		subject: "Coffee next week",
		ago: 86_400,
		seen: true,
		text: "Would Thursday morning suit you?\n\n> On Monday you wrote:\n> Let us meet next week.",
		html: None,
	},
	Mail {
		id: "demo-4",
		thread: "demo-t3",
		mailbox: "demo-a~sent",
		from: ("Robin Vale", "robin@example.com"),
		subject: "Notes from today",
		ago: 3_600 * 30,
		seen: true,
		text: "The notes from today's call are below.",
		html: None,
	},
	Mail {
		id: "demo-5",
		thread: "demo-t4",
		mailbox: "demo-b~inbox",
		from: ("Support desk", "desk@example.net"),
		subject: "Your request was received",
		ago: 3_600 * 5,
		seen: false,
		text: "We have your request and will answer within a day.",
		html: None,
	},
	Mail {
		id: "demo-6",
		thread: "demo-t5",
		mailbox: "demo-a~archive",
		from: ("Lena Marsh", "lena@example.net"),
		subject: "Last year's plan",
		ago: 86_400 * 200,
		seen: true,
		text: "For reference, last year's plan.",
		html: None,
	},
];

/// Fills an empty store with the demo mailbox, `now` being Unix seconds.
pub fn seed(store: &Store, now: i64) -> Result<()> {
	let mut mailboxes = Vec::new();
	for (id, name) in [("demo-a", "Robin Vale <robin@example.com>"), ("demo-b", "Help desk <help@example.com>")] {
		mailboxes.push(mailbox(id, name, None, None, 0));
		for (role, title) in [
			("inbox", "Inbox"),
			("drafts", "Drafts"),
			("sent", "Sent"),
			("archive", "Archive"),
			("junk", "Spam"),
			("trash", "Trash"),
		] {
			let unread = MAIL
				.iter()
				.filter(|mail| !mail.seen && mail.mailbox == format!("{id}~{role}"))
				.map(|mail| mail.thread)
				.collect::<HashSet<_>>()
				.len() as i64;
			mailboxes.push(mailbox(&format!("{id}~{role}"), title, Some(id), Some(role), unread));
		}
	}
	mailboxes.push(mailbox("demo-a~f~projects", "Projects", Some("demo-a"), None, 0));
	store.apply_mailboxes(&mailboxes)?;
	let summaries: Vec<EmailSummary> = MAIL
		.iter()
		.map(|mail| EmailSummary {
			id: mail.id.into(),
			thread_id: mail.thread.into(),
			mailbox_id: Some(mail.mailbox.into()),
			seen: mail.seen,
			flagged: false,
			from_name: mail.from.0.into(),
			from_addr: mail.from.1.into(),
			to: "Robin Vale <robin@example.com>".into(),
			to_first: "Robin Vale".into(),
			subject: mail.subject.into(),
			received_at: now - mail.ago,
			preview: mail.text.lines().next().unwrap_or_default().into(),
			has_attachment: false,
			size: mail.text.len() as i64,
		})
		.collect();
	store.apply_summaries(&summaries, &store.targets()?, &crate::outbox::PendingMail::default())?;
	let bodies: Vec<EmailBody> = MAIL
		.iter()
		.map(|mail| EmailBody {
			id: mail.id.into(),
			text: Some(mail.text.into()),
			html: mail.html.map(String::from),
			attachments: Vec::new(),
			// The support desk's mail did not pass SPF, so the demo shows the reader's sender warning.
			text_stands_in: false,
			auth_warning: (mail.id == "demo-5").then(|| {
				let warning = serde_json::json!({ "concerns": ["spf_failed"], "spoofedContact": null });
				crate::sender_warning::SenderWarning::parse(&warning).expect("a warning").stored()
			}),
		})
		.collect();
	store.apply_bodies(&bodies)
}

#[cfg(test)]
mod tests {
	use super::*;
	use crate::models::{Folder, ListScope};

	#[test]
	fn the_demo_mailbox_lists_like_synced_mail() {
		let dir = std::env::temp_dir().join(format!("kite-demo-{}", std::process::id()));
		let _ = std::fs::remove_dir_all(&dir);
		std::fs::create_dir_all(&dir).unwrap();
		let store = Store::open(&dir.join("mail.sqlite"), false).unwrap();
		seed(&store, 1_800_000_000).unwrap();
		assert_eq!(store.mailboxes().unwrap().len(), 2);
		let inbox = store.conversation_ids(&ListScope::folder(Folder::Inbox, None)).unwrap();
		assert_eq!(inbox.len(), 3);
		let rows = store.conversations(&inbox[..1]).unwrap();
		assert_eq!(rows[0].subject, "Re: The launch plan", "newest first");
		assert_eq!(rows[0].unread_count, 2);
		let thread = store.thread(rows[0].key).unwrap();
		assert!(thread.iter().all(|message| message.body_fetched));
		assert!(thread.iter().any(|message| message.html.is_some()));
		assert_eq!(store.own_folders().unwrap().len(), 1);
		let _ = std::fs::remove_dir_all(&dir);
	}
}
