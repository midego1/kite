//! New mail told to the person (PLAN.md 5.4, phase 3): a notification per new message, with Archive and Mark as
//! read, and the Dock badge. The engine finds what is new ([`crate::sync::SyncEvent::NewMail`]); this decides what
//! the system is asked to show, and turns the person's answer into an engine command. The app only hands it over to
//! the notification center (`kite_mac::notifications`), so the rules here test on Linux.
//!
//! - **What is new.** Exactly what the web tells: a message the hub announced with `new_message` while the socket
//!   was open ([`crate::sync::SyncCommand::NewMessage`]), once a sync has brought it here, unread and in neither Spam
//!   nor Trash. The server announces no mail the Screener holds or shows as a new sender, no spam or trash and
//!   nothing read where it came from; mail that arrives otherwise (approved in the Screener, moved back, imported,
//!   the first sync, a sync while the socket was closed) is shown and never told.
//! - **How many.** Up to [`ONE_BY_ONE`] messages are told one by one, newest first; more at once are told as one
//!   ("12 new messages", with who they are from), so a Mac that wakes after a night does not fill the screen.
//! - **Permission.** Asked once, the first time there is something to tell. Refused (or no notification center, as
//!   outside `Kite.app`), nothing is shown and nothing is asked again; the badge still counts.
//! - **Answers.** Archive and Mark as read act on the conversation the message is in, as `e` and `⇧I` do in the
//!   list, through the engine's outbox (so they wait offline, and a read-only sign-in changes nothing), without an
//!   Undo: no window says what was done. A click on the notification itself brings the app forward.
//! - **The badge** ([`crate::store::Store::badge_unread`]) counts what the web counts: the unread Inbox messages on
//!   the server, snoozed mail left out, moved at once by what is done here.

use crate::models::Folder;
use crate::sync::{MailAction, SyncCommand};

/// A message the engine found new.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct NewMail {
	pub message_id: String,
	/// The conversation row it is in now.
	pub conversation_key: i64,
	/// The sender's name, else the address.
	pub sender: String,
	pub subject: String,
	pub preview: String,
	/// Unix seconds, the server's `receivedAt`.
	pub received_at: i64,
}

/// Whether the app may show notifications.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Permission {
	/// Not asked yet.
	NotAsked,
	Allowed,
	/// Refused by the person (System Settings, Notifications).
	Denied,
	/// No notification center (a binary run outside `Kite.app`, or Linux).
	Unavailable,
}

/// The notification category with the two actions.
pub const CATEGORY: &str = "kite.mail";
/// The action that archives the conversation.
pub const ARCHIVE: &str = "kite.mail.archive";
/// The action that marks the conversation read.
pub const MARK_READ: &str = "kite.mail.read";
/// The most messages told one by one; more at once are told as one.
pub const ONE_BY_ONE: usize = 3;
/// How many senders the summary names.
const SUMMARY_SENDERS: usize = 3;

/// One notification for the system to show.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Alert {
	/// Names it: [`alert_id`] for one message (a second delivery of the same message replaces the first), the
	/// account's summary id for several.
	pub id: String,
	pub title: String,
	pub subtitle: String,
	pub body: String,
	/// Offers Archive and Mark as read ([`CATEGORY`]): only a notification about one message.
	pub actions: bool,
}

/// What to do with new mail.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Plan {
	/// Ask for permission first, then show `alerts` if it is given.
	pub ask: bool,
	pub alerts: Vec<Alert>,
}

/// The notifications for `mail`, new in the account `account` (its id in the app's account list), given what the
/// app may do.
pub fn plan(account: &str, mail: &[NewMail], permission: Permission) -> Plan {
	if mail.is_empty() || matches!(permission, Permission::Denied | Permission::Unavailable) {
		return Plan::default();
	}
	let mut newest: Vec<&NewMail> = mail.iter().collect();
	newest.sort_by(|a, b| b.received_at.cmp(&a.received_at).then_with(|| b.message_id.cmp(&a.message_id)));
	let alerts = if newest.len() <= ONE_BY_ONE {
		newest
			.iter()
			.map(|mail| Alert {
				id: alert_id(account, &mail.message_id),
				title: plain(&mail.sender, "Unknown sender"),
				subtitle: plain(&mail.subject, "(no subject)"),
				body: plain(&mail.preview, ""),
				actions: true,
			})
			.collect()
	} else {
		let mut senders: Vec<&str> = Vec::new();
		for mail in &newest {
			let sender = mail.sender.trim();
			if !sender.is_empty() && !senders.contains(&sender) {
				senders.push(sender);
			}
		}
		let more = senders.len().saturating_sub(SUMMARY_SENDERS);
		let mut body = senders.iter().take(SUMMARY_SENDERS).copied().collect::<Vec<_>>().join(", ");
		if more > 0 {
			body.push_str(&format!(" and {more} more"));
		}
		vec![Alert {
			id: format!("mail:{account}:summary"),
			title: format!("{} new messages", newest.len()),
			subtitle: String::new(),
			body,
			actions: false,
		}]
	};
	Plan { ask: permission == Permission::NotAsked, alerts }
}

/// The text with its whitespace folded to single spaces, or `empty` when there is none.
fn plain(text: &str, empty: &str) -> String {
	let folded = text.split_whitespace().collect::<Vec<_>>().join(" ");
	if folded.is_empty() { empty.to_string() } else { folded }
}

/// The id of the notification about one message.
pub fn alert_id(account: &str, message_id: &str) -> String {
	format!("mail:{account}:{message_id}")
}

/// The account and message of a notification's id (None for the summary and for anything not Kite mail's).
pub fn parse_alert_id(id: &str) -> Option<(&str, &str)> {
	let rest = id.strip_prefix("mail:")?;
	let (account, message) = rest.rsplit_once(':')?;
	(!account.is_empty() && !message.is_empty() && message != "summary").then_some((account, message))
}

/// What the person did with a notification.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Answer {
	/// Clicked it: the app comes forward.
	Open,
	Archive,
	MarkRead,
	/// Dismissed it, or anything else.
	Nothing,
}

/// The answer an action identifier stands for (`UNNotificationDefaultActionIdentifier` is a click).
pub fn answer(action: &str) -> Answer {
	match action {
		ARCHIVE => Answer::Archive,
		MARK_READ => Answer::MarkRead,
		"com.apple.UNNotificationDefaultActionIdentifier" => Answer::Open,
		_ => Answer::Nothing,
	}
}

/// The engine command for an answer about `message_id`; None for one that changes no mail.
pub fn command(message_id: &str, answer: Answer) -> Option<SyncCommand> {
	let action = match answer {
		Answer::Archive => MailAction::move_to(Folder::Archived),
		Answer::MarkRead => MailAction::Read(true),
		Answer::Open | Answer::Nothing => return None,
	};
	Some(SyncCommand::MessageAction { message_id: message_id.to_string(), action })
}

/// Whether the notification with this id shows as a banner while the app is in front: not new mail, which the
/// window already lists (it still goes to Notification Center), but the Agenda's reminders.
pub fn shows_in_front(id: &str) -> bool {
	!id.starts_with("mail:")
}

/// What the Dock badge says for this many unread Inbox messages: nothing for none.
pub fn badge_label(unread: i64) -> Option<String> {
	(unread > 0).then(|| unread.to_string())
}

#[cfg(test)]
mod tests {
	use super::*;

	fn mail(id: &str, sender: &str, at: i64) -> NewMail {
		NewMail {
			message_id: id.into(),
			conversation_key: 1,
			sender: sender.into(),
			subject: format!("About {id}"),
			preview: "  line one\n line two ".into(),
			received_at: at,
		}
	}

	#[test]
	fn only_reminders_show_as_a_banner_while_the_app_is_in_front() {
		assert!(!shows_in_front(&alert_id("a1", "e1")));
		assert!(!shows_in_front("mail:a1:summary"));
		assert!(shows_in_front("reminder:ev1:1700000000"));
	}

	#[test]
	fn a_few_messages_are_told_one_by_one_with_their_actions() {
		let plan = plan("a1", &[mail("e1", "Bo", 10), mail("e2", "", 20)], Permission::Allowed);
		assert!(!plan.ask);
		assert_eq!(plan.alerts.len(), 2);
		assert_eq!(plan.alerts[0].id, "mail:a1:e2", "newest first");
		assert_eq!(plan.alerts[0].title, "Unknown sender");
		assert_eq!(plan.alerts[1].title, "Bo");
		assert_eq!(plan.alerts[1].subtitle, "About e1");
		assert_eq!(plan.alerts[1].body, "line one line two");
		assert!(plan.alerts.iter().all(|alert| alert.actions));
	}

	#[test]
	fn many_at_once_are_told_as_one() {
		let new: Vec<NewMail> =
			(0..6).map(|n| mail(&format!("e{n}"), ["Bo", "Cy", "Di", "Ed"][n % 4], n as i64)).collect();
		let plan = plan("a1", &new, Permission::Allowed);
		assert_eq!(plan.alerts.len(), 1);
		let alert = &plan.alerts[0];
		assert_eq!((alert.title.as_str(), alert.actions), ("6 new messages", false));
		assert_eq!(alert.body, "Cy, Bo, Ed and 1 more");
		assert_eq!(parse_alert_id(&alert.id), None, "the summary names no message");
	}

	#[test]
	fn a_refused_permission_shows_and_asks_nothing() {
		let new = [mail("e1", "Bo", 1)];
		assert_eq!(plan("a1", &new, Permission::Denied), Plan::default());
		assert_eq!(plan("a1", &new, Permission::Unavailable), Plan::default());
		let first = plan("a1", &new, Permission::NotAsked);
		assert!(first.ask && first.alerts.len() == 1, "asked once, then shown if allowed");
		assert_eq!(plan("a1", &[], Permission::NotAsked), Plan::default(), "nothing to tell asks nothing");
	}

	#[test]
	fn answers_become_engine_commands_for_the_message() {
		assert_eq!(parse_alert_id("mail:acc:one:e7"), Some(("acc:one", "e7")));
		assert_eq!(parse_alert_id("reminder:x"), None);
		assert_eq!(parse_alert_id("mail::e7"), None);
		assert_eq!(answer(ARCHIVE), Answer::Archive);
		assert_eq!(answer(MARK_READ), Answer::MarkRead);
		assert_eq!(answer("com.apple.UNNotificationDefaultActionIdentifier"), Answer::Open);
		assert_eq!(answer("com.apple.UNNotificationDismissActionIdentifier"), Answer::Nothing);
		assert_eq!(
			command("e7", Answer::Archive),
			Some(SyncCommand::MessageAction { message_id: "e7".into(), action: MailAction::Move("archived".into()) })
		);
		assert_eq!(
			command("e7", Answer::MarkRead),
			Some(SyncCommand::MessageAction { message_id: "e7".into(), action: MailAction::Read(true) })
		);
		assert_eq!(command("e7", Answer::Open), None);
	}

	#[test]
	fn the_badge_says_the_number_or_nothing() {
		assert_eq!(badge_label(0), None);
		assert_eq!(badge_label(-1), None);
		assert_eq!(badge_label(12).as_deref(), Some("12"));
	}
}
