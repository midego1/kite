//! New mail told to the person (PLAN.md 5.4, phase 3): notifications with Archive and Mark as read, and the Dock
//! badge. `kite_core::new_mail` decides what is shown and what an answer means; this hands it to macOS
//! (`kite_mac::notifications`, `kite_mac::dock`) and routes the answers to the account's engine through the shell.

use std::cell::RefCell;

use futures::StreamExt as _;
use futures::channel::mpsc;
use gpui::App;
use kite_core::new_mail::{self, NewMail, Permission};

/// Becomes the notification center's delegate and registers the mail actions, early in the launch, so a click that
/// started the app reaches it. The answers go to the window's shell ([`crate::shell::Shell::on_notification`]).
pub fn install(cx: &mut App) {
	let (sender, mut answers) = mpsc::unbounded::<(String, String)>();
	#[cfg(target_os = "macos")]
	{
		use kite_mac::notifications;
		notifications::register_category(
			new_mail::CATEGORY,
			&[(new_mail::ARCHIVE, "Archive"), (new_mail::MARK_READ, "Mark as Read")],
		);
		notifications::listen(notifications::Listener {
			answered: Box::new(move |id, action| {
				sender.unbounded_send((id, action)).ok();
			}),
			in_front: Box::new(new_mail::shows_in_front),
		});
	}
	#[cfg(not(target_os = "macos"))]
	drop(sender);
	cx.spawn(async move |cx| {
		while let Some((id, action)) = answers.next().await {
			cx.update(|cx| {
				if let Some(shell) = crate::shell::active_shell(cx) {
					shell.update(cx, |shell, cx| shell.on_notification(&id, &action, cx));
				}
			});
		}
	})
	.detach();
}

/// Tells `mail`, new in the account `account`, as `kite_core::new_mail::plan` says: asks for permission the first
/// time, shows nothing when it is refused. The system is asked off the UI thread.
pub fn tell(account: String, mail: Vec<NewMail>, cx: &mut App) {
	cx.background_executor()
		.spawn(async move {
			let plan = new_mail::plan(&account, &mail, permission());
			if plan.alerts.is_empty() {
				return;
			}
			let thread = format!("mail:{account}");
			if plan.ask {
				#[cfg(target_os = "macos")]
				kite_mac::notifications::request_permission_then(move |granted| {
					if granted {
						show(&plan.alerts, &thread);
					}
				});
			} else {
				show(&plan.alerts, &thread);
			}
		})
		.detach();
}

/// What the person allowed (waits for the system's answer).
fn permission() -> Permission {
	#[cfg(target_os = "macos")]
	{
		use kite_mac::notifications::Authorization;
		match kite_mac::notifications::authorization() {
			Authorization::NotDetermined => Permission::NotAsked,
			Authorization::Allowed => Permission::Allowed,
			Authorization::Denied => Permission::Denied,
			Authorization::Unavailable => Permission::Unavailable,
		}
	}
	#[cfg(not(target_os = "macos"))]
	Permission::Unavailable
}

fn show(alerts: &[new_mail::Alert], thread: &str) {
	#[cfg(not(target_os = "macos"))]
	let _ = (alerts, thread);
	#[cfg(target_os = "macos")]
	for alert in alerts {
		kite_mac::notifications::deliver_note(&kite_mac::notifications::Note {
			id: &alert.id,
			title: &alert.title,
			subtitle: &alert.subtitle,
			body: &alert.body,
			category: alert.actions.then_some(new_mail::CATEGORY),
			thread: Some(thread),
		});
	}
}

thread_local! {
	/// What the badge says now, so it is set only when that changes.
	static BADGE: RefCell<Option<Option<String>>> = const { RefCell::new(None) };
}

/// Sets the Dock badge to `unread` Inbox messages as the web counts them ([`kite_core::store::Store::badge_unread`]; none
/// takes it away). UI thread.
pub fn set_badge(unread: i64) {
	let label = new_mail::badge_label(unread);
	let changed = BADGE.with(|shown| {
		let mut shown = shown.borrow_mut();
		let changed = shown.as_ref() != Some(&label);
		*shown = Some(label.clone());
		changed
	});
	#[cfg(target_os = "macos")]
	if changed {
		kite_mac::dock::set_badge(label.as_deref());
	}
	#[cfg(not(target_os = "macos"))]
	let _ = changed;
}
