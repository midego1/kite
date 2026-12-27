//! Every command of the app in one registry (PLAN.md 3.1): each has a stable id, a name, an optional key binding,
//! the menu it sits in and an enabled check. Key bindings, the menu bar and the command palette (⌘K, `palette.rs`)
//! are built from this list, so a command added here is reachable everywhere without more wiring.
//!
//! Keys use GPUI's keystroke syntax (`cmd-shift-l`, `g i` for a sequence); [`key_label`] shows them the Mac way
//! (`⇧⌘L`). A command with a `context` is a view's own (mail's, later a module's, PLAN.md 7.7): its key applies only
//! while that view (whose root element sets the key context) has the focus, and the palette lists it only there,
//! first. A key without ⌘, ⌃ or ⌥ (`j`, `/`, `g i`) never applies while a text field has the focus: there it types.

use std::rc::Rc;

use gpui::{
	Action, App, Context, KeyBinding, KeyBindingContextPredicate, KeyContext, Menu, MenuItem, NativeView, OsAction,
	Window, actions,
};
use kite_core::list_density::Density;
use kite_core::models::{Folder, ListKind};
use kite_core::sync::triage::Intent;

use crate::calendar_view::{self, CalendarView};
use crate::drive_view::{self, DriveView};

/// The menu a command is listed in, in the menu bar's order.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum MenuGroup {
	App,
	View,
	Mailbox,
	Message,
	Calendar,
	Drive,
	Window,
	Help,
}

impl MenuGroup {
	const ALL: [MenuGroup; 8] = [
		MenuGroup::App,
		MenuGroup::View,
		MenuGroup::Mailbox,
		MenuGroup::Message,
		MenuGroup::Calendar,
		MenuGroup::Drive,
		MenuGroup::Window,
		MenuGroup::Help,
	];

	fn title(self) -> &'static str {
		match self {
			MenuGroup::App => "Kite",
			MenuGroup::View => "View",
			MenuGroup::Mailbox => "Mailbox",
			MenuGroup::Message => "Message",
			MenuGroup::Calendar => "Calendar",
			MenuGroup::Drive => "Drive",
			MenuGroup::Window => "Window",
			MenuGroup::Help => "Help",
		}
	}
}

/// One command.
pub struct Command {
	/// Stable, dotted (`app.quit`): what the palette, logs and tests name it by.
	pub id: &'static str,
	/// As shown in the menu and the palette.
	pub name: &'static str,
	/// The key binding, in GPUI's syntax, or None.
	pub key: Option<&'static str>,
	/// More keys for the same command (`←` beside `k`), bound alike; the menu and palette show the first.
	pub also: &'static [&'static str],
	/// The key context its key applies in (`Mail`), or None for everywhere.
	pub context: Option<&'static str>,
	/// The module it belongs to when its id does not say so (Save to Drive, from mail), or None: off with the module.
	pub module: Option<&'static str>,
	/// The sign-in scope it needs (`calendar:write`), or None. Its enabled check refuses it without the scope too; the
	/// shortcuts sheet reads this to leave it out of a sign-in that was not granted it.
	pub scope: Option<&'static str>,
	pub menu: Option<MenuGroup>,
	/// The macOS standard action it stands for (Undo, Copy, ...), so text fields get it too.
	pub os_action: Option<OsAction>,
	/// A fresh copy of its GPUI action.
	pub action: fn() -> Box<dyn Action>,
	/// Whether it can run now. A disabled command is greyed in the menu, skipped by its key and (later) the palette.
	pub enabled: fn(&App) -> bool,
	/// Whether its menu item carries a checkmark (a choice that is in effect, as the list's density), or None.
	pub checked: Option<fn(&App) -> bool>,
	/// What it does.
	pub perform: fn(&mut App),
}

impl Command {
	pub fn is_enabled(&self, cx: &App) -> bool {
		(self.enabled)(cx)
	}

	/// Every key it is bound to: its key, then the others.
	pub fn keys(&self) -> impl Iterator<Item = &'static str> {
		self.key.into_iter().chain(self.also.iter().copied())
	}
}

fn always(_: &App) -> bool {
	true
}

/// Declares the commands: their GPUI actions, the registry ([`COMMANDS`]), the action handlers (each runs the
/// command only while it is enabled) and [`reserve_keys`] for native views.
macro_rules! commands {
	($($action:ident {
		id: $id:literal,
		name: $name:literal,
		key: $key:expr,
		$(also: $also:expr,)?
		$(context: $context:expr,)?
		$(module: $module:expr,)?
		$(scope: $scope:expr,)?
		menu: $menu:expr,
		os_action: $os:expr,
		enabled: $enabled:expr,
		$(checked: $checked:expr,)?
		perform: $perform:expr $(,)?
	}),* $(,)?) => {
		actions!(kite, [$($action),*]);

		pub static COMMANDS: &[Command] = &[$(Command {
			id: $id,
			name: $name,
			key: $key,
			also: commands!(@also $($also)?),
			context: commands!(@context $($context)?),
			module: commands!(@context $($module)?),
			scope: commands!(@context $($scope)?),
			menu: $menu,
			os_action: $os,
			action: || Box::new($action),
			enabled: $enabled,
			checked: commands!(@checked $($checked)?),
			perform: $perform,
		}),*];

		fn register_handlers(cx: &mut App) {
			$(cx.on_action(|_: &$action, cx: &mut App| {
				if let Some(command) = find($id)
					&& command.is_enabled(cx)
				{
					(command.perform)(cx);
				}
			});)*
		}

		/// Keeps a native view (the reader's web view) from swallowing the app's key bindings: the page sees keys
		/// before GPUI does.
		#[cfg_attr(not(target_os = "macos"), allow(dead_code, reason = "the web view exists only on macOS"))]
		pub fn reserve_keys(view: &NativeView) {
			$(view.reserve_action::<$action>();)*
		}
	};
	(@also) => { &[] };
	(@also $also:expr) => { $also };
	(@context) => { None };
	(@checked) => { None };
	(@checked $checked:expr) => { Some($checked) };
	(@context $context:expr) => { Some($context) };
}

/// What the window's mail view shows, while no question waits for an answer there (only the answer acts then).
fn mail(cx: &App) -> Option<crate::mail::MailState> {
	crate::mail::state(cx).filter(|state| !state.confirming)
}

fn has_mail(cx: &App) -> bool {
	mail(cx).is_some()
}

/// The mail view lists something.
fn has_rows(cx: &App) -> bool {
	mail(cx).is_some_and(|state| state.rows > 0)
}

/// A conversation is open in the reader.
fn reader_open(cx: &App) -> bool {
	mail(cx).is_some_and(|state| state.reader_open)
}

/// The message a reply or forward answers: the open conversation's last one, once its body is here (its quote is
/// never the preview).
fn answered(cx: &App) -> Option<String> {
	let mail = crate::mail::active(cx)?;
	let last = mail.read(cx).reader.as_ref()?.messages.last()?;
	last.body_fetched.then(|| last.id.clone())
}

/// A conversation is open and the account can write.
fn can_answer(cx: &App) -> bool {
	reader_open(cx) && crate::composer::host(cx).is_some() && answered(cx).is_some()
}

/// A forward also waits for a body Kite could not hand over yet: without it, it would carry nothing of the mail.
fn can_forward(cx: &App) -> bool {
	can_answer(cx)
		&& crate::mail::active(cx).is_some_and(|mail| {
			let mail = mail.read(cx);
			mail.reader.as_ref().and_then(|reader| reader.messages.last()).is_some_and(|last| !last.body_later)
		})
}

fn answer(cx: &mut App, kind: kite_core::compose::Kind) {
	if let Some(message_id) = answered(cx) {
		crate::composer::open(crate::composer::Start::Answer { kind, message_id }, cx);
	}
}

/// A question waits for its answer in the mail view.
fn mail_confirming(cx: &App) -> bool {
	crate::mail::state(cx).is_some_and(|state| state.confirming)
}

/// Runs `f` on the window's shell once the current update is done (a key runs a command while its window is being
/// updated).
fn with_shell(
	cx: &mut App,
	f: impl FnOnce(&mut crate::shell::Shell, &mut Window, &mut Context<crate::shell::Shell>) + 'static,
) {
	let (Some(shell), Some(window)) = (crate::shell::active_shell(cx), cx.active_window()) else { return };
	cx.defer(move |cx| {
		window.update(cx, |_, window, cx| shell.update(cx, |shell, cx| f(shell, window, cx))).ok();
	});
}

/// Which triage actions apply where mail is shown (`MailState::can`).
fn mail_can(cx: &App, check: fn(&kite_core::sync::triage::Allowed) -> bool) -> bool {
	mail(cx).is_some_and(|state| check(&state.can))
}

/// A triage action on the open conversation or the chosen row.
fn triage(cx: &mut App, intent: fn() -> Intent) {
	crate::mail::with_mail_intent(cx, intent());
}

/// Shows a mail list (the `g` keys).
fn go(cx: &mut App, list: ListKind) {
	with_shell(cx, move |shell, window, cx| shell.show_list(list, window, cx));
}

fn calendar_available(cx: &App) -> bool {
	crate::shell::module_available(cx, kite_core::calendar::NAME)
}

/// The Agenda is on screen.
fn calendar_shown(cx: &App) -> bool {
	crate::calendar_view::state(cx).is_some()
		&& crate::shell::shows(cx, crate::shell::Section::Module(kite_core::calendar::NAME))
}

/// The Agenda shows an event to choose, or has one chosen.
fn calendar_has_events(cx: &App) -> bool {
	calendar_ready(cx, |state| state.occurrences > 0 || state.chosen)
}

/// The Agenda is on screen with nothing being edited, and `check` holds for what it shows.
fn calendar_ready(cx: &App, check: fn(&crate::calendar_view::CalendarState) -> bool) -> bool {
	calendar_shown(cx) && crate::calendar_view::state(cx).is_some_and(|state| !state.editing && check(&state))
}

/// The Agenda is on screen with nothing being edited: its keys move it.
fn calendar_idle(cx: &App) -> bool {
	calendar_ready(cx, |_| true)
}

fn calendar(cx: &mut App, f: fn(&mut CalendarView, &mut Window, &mut Context<CalendarView>)) {
	crate::calendar_view::with_calendar(cx, f);
}

fn drive_available(cx: &App) -> bool {
	crate::shell::module_available(cx, kite_core::drive::NAME)
}

/// Drive is on screen, with no name being typed and no sheet open (its keys and menu items wait for those).
fn drive_shown(cx: &App) -> bool {
	drive_on_screen(cx) && drive_view::state(cx).is_some_and(|state| !state.editing)
}

/// Drive is on screen, whatever it is doing.
fn drive_on_screen(cx: &App) -> bool {
	drive_view::state(cx).is_some() && crate::shell::shows(cx, crate::shell::Section::Module(kite_core::drive::NAME))
}

/// Drive is on screen and idle, and `check` holds for what it shows.
fn drive_ready(cx: &App, check: fn(&drive_view::DriveState) -> bool) -> bool {
	drive_shown(cx) && drive_view::state(cx).is_some_and(|state| check(&state))
}

/// Drive lists something to choose.
fn drive_has_rows(cx: &App) -> bool {
	drive_shown(cx) && drive_view::state(cx).is_some_and(|state| state.rows > 0)
}

/// Drive has an item chosen.
fn drive_chosen(cx: &App) -> bool {
	drive_shown(cx) && drive_view::state(cx).is_some_and(|state| state.chosen)
}

/// Drive has a file chosen.
fn drive_file(cx: &App) -> bool {
	drive_shown(cx) && drive_view::state(cx).is_some_and(|state| state.file)
}

fn drive(cx: &mut App, f: fn(&mut DriveView, &mut Window, &mut Context<DriveView>)) {
	drive_view::with_drive(cx, f);
}

commands! {
	About {
		id: "app.about",
		name: "About Kite",
		key: None,
		menu: Some(MenuGroup::App),
		os_action: None,
		enabled: always,
		perform: |cx| crate::shell::show_about(cx),
	},
	CheckForUpdates {
		id: "app.check_for_updates",
		name: "Check for Updates…",
		key: None,
		menu: Some(MenuGroup::App),
		os_action: None,
		enabled: |_| crate::updates::can_check(),
		perform: |_| crate::updates::check(),
	},
	BetaUpdates {
		id: "app.beta_updates",
		name: "Get Beta Updates",
		key: None,
		menu: Some(MenuGroup::App),
		os_action: None,
		enabled: |_| crate::updates::available(),
		checked: |_| crate::updates::channel() == kite_core::update_channel::Channel::Beta,
		perform: crate::updates::toggle_beta,
	},
	Hide {
		id: "app.hide",
		name: "Hide Kite",
		key: Some("cmd-h"),
		menu: Some(MenuGroup::App),
		os_action: None,
		enabled: always,
		perform: |cx| cx.hide(),
	},
	Quit {
		id: "app.quit",
		name: "Quit Kite",
		key: Some("cmd-q"),
		menu: Some(MenuGroup::App),
		os_action: None,
		enabled: always,
		perform: |cx| cx.quit(),
	},
	ToggleAppearance {
		id: "view.toggle_appearance",
		name: "Switch Light and Dark",
		key: Some("cmd-shift-l"),
		menu: Some(MenuGroup::View),
		os_action: None,
		enabled: always,
		perform: |cx| crate::shell::toggle_appearance(cx),
	},
	DensityCompact {
		id: "view.density_compact",
		name: "Density: Compact",
		key: None,
		menu: Some(MenuGroup::View),
		os_action: None,
		enabled: always,
		checked: |cx| crate::mail::density(cx) == Density::Compact,
		perform: |cx| crate::mail::set_density(Density::Compact, cx),
	},
	DensityDefault {
		id: "view.density_default",
		name: "Density: Default",
		key: None,
		menu: Some(MenuGroup::View),
		os_action: None,
		enabled: always,
		checked: |cx| crate::mail::density(cx) == Density::Default,
		perform: |cx| crate::mail::set_density(Density::Default, cx),
	},
	DensityComfortable {
		id: "view.density_comfortable",
		name: "Density: Comfortable",
		key: None,
		menu: Some(MenuGroup::View),
		os_action: None,
		enabled: always,
		checked: |cx| crate::mail::density(cx) == Density::Comfortable,
		perform: |cx| crate::mail::set_density(Density::Comfortable, cx),
	},
	CommandPalette {
		id: "view.command_palette",
		name: "Command Palette",
		key: Some("cmd-k"),
		menu: Some(MenuGroup::View),
		os_action: None,
		enabled: |cx| crate::shell::active_shell(cx).is_some(),
		perform: |cx| {
			let Some(shell) = crate::shell::active_shell(cx) else { return };
			let Some(window) = cx.active_window() else { return };
			cx.defer(move |cx| {
				window.update(cx, |_, window, cx| shell.update(cx, |shell, cx| shell.toggle_palette(window, cx))).ok();
			});
		},
	},
	ShowMail {
		id: "view.show_mail",
		name: "Show Mail",
		key: Some("cmd-1"),
		menu: Some(MenuGroup::View),
		os_action: None,
		enabled: has_mail,
		perform: |cx| with_shell(cx, |shell, window, cx| shell.set_section(crate::shell::Section::Mail, window, cx)),
	},
	OpenCalendar {
		id: "calendar.open",
		name: "Open Calendar",
		key: Some("cmd-2"),
		also: &["g c"],
		menu: Some(MenuGroup::View),
		os_action: None,
		enabled: calendar_available,
		perform: |cx| with_shell(cx, |shell, window, cx| shell.show_module(kite_core::calendar::NAME, window, cx)),
	},
	OpenDrive {
		id: "drive.open",
		name: "Open Drive",
		key: Some("cmd-3"),
		also: &["g f"],
		menu: Some(MenuGroup::View),
		os_action: None,
		enabled: drive_available,
		perform: |cx| with_shell(cx, |shell, window, cx| shell.show_module(kite_core::drive::NAME, window, cx)),
	},
	SearchMail {
		id: "mail.search",
		name: "Search Mail",
		key: Some("/"),
		context: crate::mail::CONTEXT,
		menu: Some(MenuGroup::Mailbox),
		os_action: None,
		enabled: has_mail,
		perform: |cx| crate::mail::with_mail(cx, |mail, window, cx| mail.focus_search(window, cx)),
	},
	SyncNow {
		id: "mail.sync",
		name: "Check for Mail",
		key: Some("cmd-r"),
		context: crate::mail::CONTEXT,
		menu: Some(MenuGroup::Mailbox),
		os_action: None,
		enabled: has_mail,
		perform: |cx| crate::mail::with_mail(cx, |mail, window, cx| mail.sync_now(window, cx)),
	},
	NextConversation {
		id: "mail.next",
		name: "Next Conversation",
		key: Some("j"),
		context: crate::mail::CONTEXT,
		menu: Some(MenuGroup::Mailbox),
		os_action: None,
		enabled: has_rows,
		perform: |cx| crate::mail::with_mail(cx, |mail, window, cx| mail.select_next(window, cx)),
	},
	PreviousConversation {
		id: "mail.previous",
		name: "Previous Conversation",
		key: Some("k"),
		context: crate::mail::CONTEXT,
		menu: Some(MenuGroup::Mailbox),
		os_action: None,
		enabled: has_rows,
		perform: |cx| crate::mail::with_mail(cx, |mail, window, cx| mail.select_previous(window, cx)),
	},
	OpenConversation {
		id: "mail.open",
		name: "Open Conversation",
		key: Some("enter"),
		context: crate::mail::CONTEXT,
		menu: Some(MenuGroup::Mailbox),
		os_action: None,
		enabled: has_rows,
		perform: |cx| crate::mail::with_mail(cx, |mail, window, cx| mail.open_selected(window, cx)),
	},
	CloseConversation {
		id: "mail.close",
		name: "Close Conversation",
		key: Some("escape"),
		context: crate::mail::CONTEXT,
		menu: Some(MenuGroup::Mailbox),
		os_action: None,
		enabled: reader_open,
		perform: |cx| crate::mail::with_mail(cx, |mail, _, cx| mail.close_reader(cx)),
	},
	LoadImages {
		id: "mail.load_images",
		name: "Load Images",
		key: Some("cmd-shift-i"),
		context: crate::mail::CONTEXT,
		menu: Some(MenuGroup::Mailbox),
		os_action: None,
		enabled: |cx| mail(cx).is_some_and(|state| state.remote_images),
		perform: |cx| crate::mail::with_mail(cx, |mail, window, cx| mail.load_images(window, cx)),
	},
	NewMessage {
		id: "mail.new_message",
		name: "New Message",
		key: Some("c"),
		also: &["cmd-n"],
		context: crate::mail::CONTEXT,
		menu: Some(MenuGroup::Message),
		os_action: None,
		enabled: |cx| has_mail(cx) && crate::composer::host(cx).is_some(),
		perform: |cx| {
			let mailbox_key = crate::mail::active(cx).and_then(|mail| mail.read(cx).scope.mailbox_key);
			crate::composer::open(crate::composer::Start::New { mailbox_key }, cx);
		},
	},
	Reply {
		id: "mail.reply",
		name: "Reply",
		key: Some("r"),
		context: crate::mail::CONTEXT,
		menu: Some(MenuGroup::Message),
		os_action: None,
		enabled: can_answer,
		perform: |cx| answer(cx, kite_core::compose::Kind::Reply),
	},
	ReplyAll {
		id: "mail.reply_all",
		name: "Reply All",
		key: Some("a"),
		also: &["shift-r"],
		context: crate::mail::CONTEXT,
		menu: Some(MenuGroup::Message),
		os_action: None,
		enabled: can_answer,
		perform: |cx| answer(cx, kite_core::compose::Kind::ReplyAll),
	},
	Forward {
		id: "mail.forward",
		name: "Forward",
		key: Some("f"),
		context: crate::mail::CONTEXT,
		menu: Some(MenuGroup::Message),
		os_action: None,
		enabled: can_forward,
		perform: |cx| answer(cx, kite_core::compose::Kind::Forward),
	},
	Archive {
		id: "mail.archive",
		name: "Archive",
		key: Some("e"),
		also: &["y"],
		context: crate::mail::CONTEXT,
		scope: kite_core::oauth::ORGANIZE_SCOPE,
		menu: Some(MenuGroup::Message),
		os_action: None,
		enabled: |cx| mail_can(cx, |can| can.archive),
		perform: |cx| triage(cx, || Intent::Archive),
	},
	Delete {
		id: "mail.delete",
		name: "Delete",
		key: Some("#"),
		also: &["backspace", "delete"],
		context: crate::mail::CONTEXT,
		scope: kite_core::oauth::ORGANIZE_SCOPE,
		menu: Some(MenuGroup::Message),
		os_action: None,
		enabled: |cx| mail_can(cx, |can| can.delete),
		perform: |cx| triage(cx, || Intent::Delete),
	},
	DeleteForever {
		id: "mail.delete_forever",
		name: "Delete Forever…",
		key: None,
		context: crate::mail::CONTEXT,
		scope: kite_core::oauth::ORGANIZE_SCOPE,
		menu: Some(MenuGroup::Message),
		os_action: None,
		enabled: |cx| mail_can(cx, |can| can.delete_forever),
		perform: |cx| triage(cx, || Intent::DeleteForever),
	},
	MoveToSpam {
		id: "mail.spam",
		name: "Move to Spam",
		key: Some("!"),
		context: crate::mail::CONTEXT,
		scope: kite_core::oauth::ORGANIZE_SCOPE,
		menu: Some(MenuGroup::Message),
		os_action: None,
		enabled: |cx| mail_can(cx, |can| can.spam),
		perform: |cx| triage(cx, || Intent::MoveToSpam),
	},
	ToggleStar {
		id: "mail.star",
		name: "Star or Unstar",
		key: Some("s"),
		context: crate::mail::CONTEXT,
		scope: kite_core::oauth::ORGANIZE_SCOPE,
		menu: Some(MenuGroup::Message),
		os_action: None,
		enabled: |cx| mail_can(cx, |can| can.star),
		perform: |cx| triage(cx, || Intent::ToggleStar),
	},
	MarkRead {
		id: "mail.mark_read",
		name: "Mark as Read",
		key: Some("shift-i"),
		context: crate::mail::CONTEXT,
		scope: kite_core::oauth::ORGANIZE_SCOPE,
		menu: Some(MenuGroup::Message),
		os_action: None,
		enabled: |cx| mail_can(cx, |can| can.read),
		perform: |cx| triage(cx, || Intent::MarkRead),
	},
	MarkUnread {
		id: "mail.mark_unread",
		name: "Mark as Unread",
		key: Some("shift-u"),
		context: crate::mail::CONTEXT,
		scope: kite_core::oauth::ORGANIZE_SCOPE,
		menu: Some(MenuGroup::Message),
		os_action: None,
		enabled: |cx| mail_can(cx, |can| can.unread),
		perform: |cx| triage(cx, || Intent::MarkUnread),
	},
	MoveToInbox {
		id: "mail.to_inbox",
		name: "Move to Inbox",
		key: None,
		context: crate::mail::CONTEXT,
		scope: kite_core::oauth::ORGANIZE_SCOPE,
		menu: Some(MenuGroup::Message),
		os_action: None,
		enabled: |cx| mail_can(cx, |can| can.inbox),
		perform: |cx| triage(cx, || Intent::ToInbox),
	},
	MoveTo {
		id: "mail.move",
		name: "Move to…",
		key: Some("v"),
		context: crate::mail::CONTEXT,
		scope: kite_core::oauth::ORGANIZE_SCOPE,
		menu: Some(MenuGroup::Message),
		os_action: None,
		enabled: |cx| mail_can(cx, |can| can.move_to),
		perform: |cx| with_shell(cx, |shell, window, cx| shell.choose_folder(window, cx)),
	},
	UndoMail {
		id: "mail.undo",
		name: "Undo",
		key: Some("cmd-z"),
		context: crate::mail::CONTEXT,
		menu: Some(MenuGroup::Message),
		os_action: None,
		enabled: |cx| mail(cx).is_some_and(|state| state.can_undo),
		perform: |cx| crate::mail::with_mail(cx, |mail, window, cx| mail.undo(window, cx)),
	},
	ConfirmMail {
		id: "mail.confirm",
		name: "Confirm",
		key: Some("enter"),
		context: crate::mail::CONFIRM_CONTEXT,
		menu: None,
		os_action: None,
		enabled: mail_confirming,
		perform: |cx| crate::mail::with_mail(cx, |mail, window, cx| mail.answer(true, window, cx)),
	},
	CancelMail {
		id: "mail.cancel",
		name: "Cancel",
		key: Some("escape"),
		context: crate::mail::CONFIRM_CONTEXT,
		menu: None,
		os_action: None,
		enabled: mail_confirming,
		perform: |cx| crate::mail::with_mail(cx, |mail, window, cx| mail.answer(false, window, cx)),
	},
	GoInbox {
		id: "mail.go_inbox",
		name: "Go to Inbox",
		key: Some("g i"),
		context: crate::mail::CONTEXT,
		menu: Some(MenuGroup::Mailbox),
		os_action: None,
		enabled: has_mail,
		perform: |cx| go(cx, ListKind::Folder(Folder::Inbox)),
	},
	GoStarred {
		id: "mail.go_starred",
		name: "Go to Starred",
		key: Some("g s"),
		context: crate::mail::CONTEXT,
		menu: Some(MenuGroup::Mailbox),
		os_action: None,
		enabled: has_mail,
		perform: |cx| go(cx, ListKind::Starred),
	},
	GoSent {
		id: "mail.go_sent",
		name: "Go to Sent",
		key: Some("g t"),
		context: crate::mail::CONTEXT,
		menu: Some(MenuGroup::Mailbox),
		os_action: None,
		enabled: has_mail,
		perform: |cx| go(cx, ListKind::Folder(Folder::Sent)),
	},
	GoDrafts {
		id: "mail.go_drafts",
		name: "Go to Drafts",
		key: Some("g d"),
		context: crate::mail::CONTEXT,
		menu: Some(MenuGroup::Mailbox),
		os_action: None,
		enabled: has_mail,
		perform: |cx| go(cx, ListKind::Folder(Folder::Drafts)),
	},
	GoArchive {
		id: "mail.go_archive",
		name: "Go to Archive",
		key: Some("g a"),
		context: crate::mail::CONTEXT,
		menu: Some(MenuGroup::Mailbox),
		os_action: None,
		enabled: has_mail,
		perform: |cx| go(cx, ListKind::Folder(Folder::Archived)),
	},
	GoSpam {
		id: "mail.go_spam",
		name: "Go to Spam",
		key: Some("g !"),
		context: crate::mail::CONTEXT,
		menu: Some(MenuGroup::Mailbox),
		os_action: None,
		enabled: has_mail,
		perform: |cx| go(cx, ListKind::Folder(Folder::Spam)),
	},
	GoTrash {
		id: "mail.go_trash",
		name: "Go to Trash",
		key: Some("g x"),
		context: crate::mail::CONTEXT,
		menu: Some(MenuGroup::Mailbox),
		os_action: None,
		enabled: has_mail,
		perform: |cx| go(cx, ListKind::Folder(Folder::Trash)),
	},
	CalendarToday {
		id: "calendar.today",
		name: "Go to Today",
		key: Some("t"),
		context: calendar_view::CONTEXT,
		menu: Some(MenuGroup::Calendar),
		os_action: None,
		enabled: calendar_idle,
		perform: |cx| calendar(cx, CalendarView::today),
	},
	CalendarNext {
		id: "calendar.next",
		name: "Next Period",
		key: Some("j"),
		also: &["right"],
		context: calendar_view::CONTEXT,
		menu: Some(MenuGroup::Calendar),
		os_action: None,
		enabled: calendar_idle,
		perform: |cx| calendar(cx, CalendarView::next),
	},
	CalendarPrevious {
		id: "calendar.previous",
		name: "Previous Period",
		key: Some("k"),
		also: &["left"],
		context: calendar_view::CONTEXT,
		menu: Some(MenuGroup::Calendar),
		os_action: None,
		enabled: calendar_idle,
		perform: |cx| calendar(cx, CalendarView::previous),
	},
	CalendarDay {
		id: "calendar.day",
		name: "Day",
		key: Some("d"),
		context: calendar_view::CONTEXT,
		menu: Some(MenuGroup::Calendar),
		os_action: None,
		enabled: calendar_idle,
		perform: |cx| calendar(cx, CalendarView::show_day),
	},
	CalendarWeek {
		id: "calendar.week",
		name: "Week",
		key: Some("w"),
		context: calendar_view::CONTEXT,
		menu: Some(MenuGroup::Calendar),
		os_action: None,
		enabled: calendar_idle,
		perform: |cx| calendar(cx, CalendarView::show_week),
	},
	CalendarMonth {
		id: "calendar.month",
		name: "Month",
		key: Some("m"),
		context: calendar_view::CONTEXT,
		menu: Some(MenuGroup::Calendar),
		os_action: None,
		enabled: calendar_idle,
		perform: |cx| calendar(cx, CalendarView::show_month),
	},
	CalendarGoToDate {
		id: "calendar.go_to_date",
		name: "Go to Date…",
		key: Some("cmd-shift-d"),
		context: calendar_view::CONTEXT,
		menu: Some(MenuGroup::Calendar),
		os_action: None,
		enabled: calendar_idle,
		perform: |cx| calendar(cx, CalendarView::go_to_date),
	},
	CalendarNextEvent {
		id: "calendar.next_event",
		name: "Next Event",
		key: Some("down"),
		context: calendar_view::CONTEXT,
		menu: Some(MenuGroup::Calendar),
		os_action: None,
		enabled: calendar_has_events,
		perform: |cx| calendar(cx, CalendarView::next_event),
	},
	CalendarPreviousEvent {
		id: "calendar.previous_event",
		name: "Previous Event",
		key: Some("up"),
		context: calendar_view::CONTEXT,
		menu: Some(MenuGroup::Calendar),
		os_action: None,
		enabled: calendar_has_events,
		perform: |cx| calendar(cx, CalendarView::previous_event),
	},
	CalendarOpenEvent {
		id: "calendar.open_event",
		name: "Open Event",
		key: Some("enter"),
		context: calendar_view::CONTEXT,
		menu: Some(MenuGroup::Calendar),
		os_action: None,
		enabled: calendar_has_events,
		perform: |cx| calendar(cx, CalendarView::open_event),
	},
	CalendarClose {
		id: "calendar.close",
		name: "Close Event",
		key: Some("escape"),
		context: calendar_view::CONTEXT,
		menu: Some(MenuGroup::Calendar),
		os_action: None,
		enabled: |cx| calendar_shown(cx) && calendar_view::state(cx).is_some_and(|state| state.chosen || state.searching || state.editing),
		perform: |cx| calendar(cx, CalendarView::close),
	},
	CalendarSearch {
		id: "calendar.search",
		name: "Search Events",
		key: Some("/"),
		context: calendar_view::CONTEXT,
		menu: Some(MenuGroup::Calendar),
		os_action: None,
		enabled: calendar_idle,
		perform: |cx| calendar(cx, CalendarView::focus_search),
	},
	CalendarOpenInBrowser {
		id: "calendar.open_in_browser",
		name: "Open in Browser",
		key: None,
		context: calendar_view::CONTEXT,
		menu: Some(MenuGroup::Calendar),
		os_action: None,
		enabled: calendar_idle,
		perform: |cx| calendar(cx, CalendarView::open_in_browser),
	},
	CalendarRefresh {
		id: "calendar.refresh",
		name: "Check for Changes",
		key: Some("cmd-r"),
		context: calendar_view::CONTEXT,
		menu: Some(MenuGroup::Calendar),
		os_action: None,
		enabled: calendar_idle,
		perform: |cx| calendar(cx, CalendarView::refresh),
	},
	CalendarNew {
		id: "calendar.new",
		name: "New Event",
		key: Some("c"),
		also: &["cmd-n"],
		context: calendar_view::CONTEXT,
		scope: kite_core::oauth::CALENDAR_WRITE_SCOPE,
		menu: Some(MenuGroup::Calendar),
		os_action: None,
		enabled: |cx| calendar_ready(cx, |state| state.writable),
		perform: |cx| calendar(cx, CalendarView::new_event),
	},
	CalendarEdit {
		id: "calendar.edit",
		name: "Edit Event",
		key: Some("cmd-e"),
		context: calendar_view::CONTEXT,
		scope: kite_core::oauth::CALENDAR_WRITE_SCOPE,
		menu: Some(MenuGroup::Calendar),
		os_action: None,
		enabled: |cx| calendar_ready(cx, |state| state.writable && state.chosen),
		perform: |cx| calendar(cx, CalendarView::edit_event),
	},
	CalendarDelete {
		id: "calendar.delete",
		name: "Delete Event",
		key: Some("backspace"),
		also: &["delete"],
		context: calendar_view::CONTEXT,
		scope: kite_core::oauth::CALENDAR_WRITE_SCOPE,
		menu: Some(MenuGroup::Calendar),
		os_action: None,
		enabled: |cx| calendar_ready(cx, |state| state.writable && state.chosen),
		perform: |cx| calendar(cx, CalendarView::delete),
	},
	CalendarUndo {
		id: "calendar.undo",
		name: "Undo Calendar Change",
		key: Some("cmd-z"),
		context: calendar_view::CONTEXT,
		menu: Some(MenuGroup::Calendar),
		os_action: None,
		enabled: |cx| calendar_ready(cx, |state| state.can_undo),
		perform: |cx| calendar(cx, CalendarView::undo),
	},
	CalendarReminders {
		id: "calendar.reminders",
		name: "Change Reminder Time",
		key: None,
		context: calendar_view::CONTEXT,
		menu: Some(MenuGroup::Calendar),
		os_action: None,
		enabled: calendar_idle,
		perform: |cx| calendar(cx, CalendarView::next_reminder),
	},
	CalendarRemindersOnOff {
		id: "calendar.reminders_on_off",
		name: "Turn Reminders On or Off",
		key: None,
		context: calendar_view::CONTEXT,
		menu: Some(MenuGroup::Calendar),
		os_action: None,
		enabled: calendar_idle,
		perform: |cx| calendar(cx, CalendarView::toggle_reminders),
	},
	DriveMine {
		id: "drive.my_drive",
		name: "My Drive",
		key: Some("cmd-shift-i"),
		context: drive_view::CONTEXT,
		menu: Some(MenuGroup::Drive),
		os_action: None,
		enabled: drive_shown,
		perform: |cx| drive(cx, DriveView::show_mine),
	},
	DriveRecent {
		id: "drive.recent",
		name: "Recent",
		key: Some("cmd-shift-f"),
		context: drive_view::CONTEXT,
		menu: Some(MenuGroup::Drive),
		os_action: None,
		enabled: drive_shown,
		perform: |cx| drive(cx, DriveView::show_recent),
	},
	DriveShared {
		id: "drive.shared",
		name: "Shared with Me",
		key: Some("cmd-shift-s"),
		context: drive_view::CONTEXT,
		menu: Some(MenuGroup::Drive),
		os_action: None,
		enabled: drive_shown,
		perform: |cx| drive(cx, DriveView::show_shared),
	},
	DriveTrash {
		id: "drive.trash",
		name: "Trash",
		key: None,
		context: drive_view::CONTEXT,
		menu: Some(MenuGroup::Drive),
		os_action: None,
		enabled: drive_shown,
		perform: |cx| drive(cx, DriveView::show_trash),
	},
	DriveNext {
		id: "drive.next",
		name: "Next Item",
		key: Some("down"),
		also: &["j"],
		context: drive_view::CONTEXT,
		menu: Some(MenuGroup::Drive),
		os_action: None,
		enabled: drive_has_rows,
		perform: |cx| drive(cx, DriveView::next),
	},
	DrivePrevious {
		id: "drive.previous",
		name: "Previous Item",
		key: Some("up"),
		also: &["k"],
		context: drive_view::CONTEXT,
		menu: Some(MenuGroup::Drive),
		os_action: None,
		enabled: drive_has_rows,
		perform: |cx| drive(cx, DriveView::previous),
	},
	DriveOpenItem {
		id: "drive.open_item",
		name: "Open",
		key: Some("cmd-down"),
		also: &["cmd-o"],
		context: drive_view::CONTEXT,
		menu: Some(MenuGroup::Drive),
		os_action: None,
		enabled: drive_chosen,
		perform: |cx| drive(cx, DriveView::open_chosen),
	},
	DriveUp {
		id: "drive.up",
		name: "Enclosing Folder",
		key: Some("cmd-up"),
		context: drive_view::CONTEXT,
		menu: Some(MenuGroup::Drive),
		os_action: None,
		enabled: |cx| drive_shown(cx) && drive_view::state(cx).is_some_and(|state| state.in_folder),
		perform: |cx| drive(cx, DriveView::go_up),
	},
	DriveQuickLook {
		id: "drive.quick_look",
		name: "Quick Look",
		key: Some("space"),
		also: &["cmd-y"],
		context: drive_view::CONTEXT,
		menu: Some(MenuGroup::Drive),
		os_action: None,
		enabled: |cx| drive_file(cx) || drive_view::state(cx).is_some_and(|state| state.quick_look),
		perform: |cx| drive(cx, DriveView::quick_look),
	},
	DriveClose {
		id: "drive.close",
		name: "Close Quick Look or Search",
		key: Some("escape"),
		context: drive_view::CONTEXT,
		menu: None,
		os_action: None,
		enabled: |cx| {
			drive_on_screen(cx)
				&& drive_view::state(cx).is_some_and(|state| {
					state.quick_look || state.searching || state.chosen || state.editing || state.transfers_open
				})
		},
		perform: |cx| drive(cx, DriveView::close),
	},
	DriveSearch {
		id: "drive.search",
		name: "Search in Drive",
		key: Some("/"),
		also: &["cmd-f"],
		context: drive_view::CONTEXT,
		menu: Some(MenuGroup::Drive),
		os_action: None,
		enabled: drive_shown,
		perform: |cx| drive(cx, DriveView::focus_search),
	},
	DriveSortName {
		id: "drive.sort_name",
		name: "Sort by Name",
		key: Some("ctrl-alt-cmd-1"),
		context: drive_view::CONTEXT,
		menu: Some(MenuGroup::Drive),
		os_action: None,
		enabled: drive_shown,
		perform: |cx| drive(cx, DriveView::sort_name),
	},
	DriveSortOwner {
		id: "drive.sort_owner",
		name: "Sort by Owner",
		key: Some("ctrl-alt-cmd-2"),
		context: drive_view::CONTEXT,
		menu: Some(MenuGroup::Drive),
		os_action: None,
		enabled: drive_shown,
		perform: |cx| drive(cx, DriveView::sort_owner),
	},
	DriveSortModified {
		id: "drive.sort_modified",
		name: "Sort by Date Modified",
		key: Some("ctrl-alt-cmd-3"),
		context: drive_view::CONTEXT,
		menu: Some(MenuGroup::Drive),
		os_action: None,
		enabled: drive_shown,
		perform: |cx| drive(cx, DriveView::sort_modified),
	},
	DriveSortSize {
		id: "drive.sort_size",
		name: "Sort by Size",
		key: Some("ctrl-alt-cmd-4"),
		context: drive_view::CONTEXT,
		menu: Some(MenuGroup::Drive),
		os_action: None,
		enabled: drive_shown,
		perform: |cx| drive(cx, DriveView::sort_size),
	},
	DriveDownloadTo {
		id: "drive.download_to",
		name: "Download To…",
		key: Some("alt-cmd-s"),
		context: drive_view::CONTEXT,
		menu: Some(MenuGroup::Drive),
		os_action: None,
		enabled: drive_file,
		perform: |cx| drive(cx, DriveView::download_to),
	},
	DriveShowInFinder {
		id: "drive.show_in_finder",
		name: "Show in Finder",
		key: Some("alt-cmd-r"),
		context: drive_view::CONTEXT,
		menu: Some(MenuGroup::Drive),
		os_action: None,
		enabled: |cx| drive_file(cx) && drive_view::state(cx).is_some_and(|state| state.cached),
		perform: |cx| drive(cx, DriveView::show_in_finder),
	},
	DriveOpenInBrowser {
		id: "drive.open_in_browser",
		name: "Open in Browser",
		key: None,
		context: drive_view::CONTEXT,
		menu: Some(MenuGroup::Drive),
		os_action: None,
		enabled: drive_shown,
		perform: |cx| drive(cx, DriveView::open_in_browser),
	},
	DriveNewFolder {
		id: "drive.new_folder",
		name: "New Folder",
		key: Some("cmd-shift-n"),
		context: drive_view::CONTEXT,
		scope: kite_core::drive::api::WRITE_SCOPE,
		menu: Some(MenuGroup::Drive),
		os_action: None,
		enabled: |cx| drive_ready(cx, |state| state.can_write && state.takes_new),
		perform: |cx| drive(cx, DriveView::new_folder),
	},
	DriveUpload {
		id: "drive.upload",
		name: "Upload Files…",
		key: Some("cmd-shift-u"),
		context: drive_view::CONTEXT,
		scope: kite_core::drive::api::WRITE_SCOPE,
		menu: Some(MenuGroup::Drive),
		os_action: None,
		enabled: |cx| drive_ready(cx, |state| state.can_upload && state.takes_new),
		perform: |cx| drive(cx, DriveView::upload),
	},
	DriveRename {
		id: "drive.rename",
		name: "Rename",
		key: Some("enter"),
		context: drive_view::CONTEXT,
		scope: kite_core::drive::api::WRITE_SCOPE,
		menu: Some(MenuGroup::Drive),
		os_action: None,
		enabled: |cx| drive_ready(cx, |state| state.can_write && state.allowed.rename),
		perform: |cx| drive(cx, DriveView::rename),
	},
	DriveMoveTo {
		id: "drive.move_to",
		name: "Move To…",
		key: Some("cmd-shift-m"),
		context: drive_view::CONTEXT,
		scope: kite_core::drive::api::WRITE_SCOPE,
		menu: Some(MenuGroup::Drive),
		os_action: None,
		enabled: |cx| drive_ready(cx, |state| state.can_write && state.allowed.move_it),
		perform: |cx| drive(cx, DriveView::move_to),
	},
	DriveMoveToTrash {
		id: "drive.move_to_trash",
		name: "Move to Trash",
		key: Some("cmd-backspace"),
		also: &["cmd-delete"],
		context: drive_view::CONTEXT,
		scope: kite_core::drive::api::WRITE_SCOPE,
		menu: Some(MenuGroup::Drive),
		os_action: None,
		enabled: |cx| drive_ready(cx, |state| state.can_write && state.allowed.trash),
		perform: |cx| drive(cx, DriveView::move_to_trash),
	},
	DriveRestore {
		id: "drive.restore",
		name: "Restore from Trash",
		key: None,
		context: drive_view::CONTEXT,
		scope: kite_core::drive::api::WRITE_SCOPE,
		menu: Some(MenuGroup::Drive),
		os_action: None,
		enabled: |cx| drive_ready(cx, |state| state.can_write && state.allowed.restore),
		perform: |cx| drive(cx, DriveView::restore),
	},
	DriveDeleteForever {
		id: "drive.delete_forever",
		name: "Delete Immediately…",
		key: Some("alt-cmd-backspace"),
		context: drive_view::CONTEXT,
		scope: kite_core::drive::api::WRITE_SCOPE,
		menu: Some(MenuGroup::Drive),
		os_action: None,
		enabled: |cx| drive_ready(cx, |state| state.can_write && state.allowed.delete_forever),
		perform: |cx| drive(cx, DriveView::delete_forever),
	},
	DriveShare {
		id: "drive.share",
		name: "Share…",
		key: None,
		context: drive_view::CONTEXT,
		scope: kite_core::drive::api::WRITE_SCOPE,
		menu: Some(MenuGroup::Drive),
		os_action: None,
		enabled: |cx| drive_ready(cx, |state| state.can_write && state.allowed.share),
		perform: |cx| drive(cx, DriveView::share),
	},
	DriveCopyLink {
		id: "drive.copy_link",
		name: "Copy Link",
		key: Some("alt-cmd-c"),
		context: drive_view::CONTEXT,
		scope: kite_core::drive::api::WRITE_SCOPE,
		menu: Some(MenuGroup::Drive),
		os_action: None,
		enabled: |cx| drive_ready(cx, |state| state.can_write && state.allowed.links),
		perform: |cx| drive(cx, DriveView::copy_link),
	},
	DriveUndo {
		id: "drive.undo",
		name: "Undo Drive Change",
		key: Some("cmd-z"),
		context: drive_view::CONTEXT,
		menu: Some(MenuGroup::Drive),
		os_action: None,
		enabled: |cx| drive_ready(cx, |state| state.can_undo),
		perform: |cx| drive(cx, DriveView::undo),
	},
	DriveTransfers {
		id: "drive.transfers",
		name: "Show Uploads",
		key: Some("alt-cmd-l"),
		context: drive_view::CONTEXT,
		menu: Some(MenuGroup::Drive),
		os_action: None,
		enabled: |cx| drive_ready(cx, |state| state.transfers),
		perform: |cx| drive(cx, DriveView::toggle_transfers),
	},
	DriveRefresh {
		id: "drive.refresh",
		name: "Check for Changes",
		key: Some("cmd-r"),
		context: drive_view::CONTEXT,
		menu: Some(MenuGroup::Drive),
		os_action: None,
		enabled: drive_shown,
		perform: |cx| drive(cx, DriveView::refresh),
	},
	SaveAttachmentsToDrive {
		id: "mail.save_attachments_to_drive",
		name: "Save Attachments to Drive…",
		key: Some("ctrl-cmd-s"),
		context: crate::mail::CONTEXT,
		module: kite_core::drive::NAME,
		scope: kite_core::drive::api::WRITE_SCOPE,
		menu: Some(MenuGroup::Mailbox),
		os_action: None,
		enabled: |cx| crate::mail_attachments::saveable(cx).is_some(),
		perform: |cx| crate::mail::with_mail(cx, crate::mail_attachments::save_all),
	},
	SignOut {
		id: "account.sign_out",
		name: "Sign Out",
		key: None,
		menu: Some(MenuGroup::App),
		os_action: None,
		enabled: crate::shell::has_account,
		perform: |cx| {
			let Some(shell) = crate::shell::active_shell(cx) else { return };
			let Some(window) = cx.active_window() else { return };
			cx.defer(move |cx| {
				window.update(cx, |_, window, cx| shell.update(cx, |shell, cx| shell.sign_out(window, cx))).ok();
			});
		},
	},
	Minimize {
		id: "window.minimize",
		name: "Minimize",
		key: Some("cmd-m"),
		menu: Some(MenuGroup::Window),
		os_action: None,
		enabled: |cx| cx.active_window().is_some(),
		perform: |cx| {
			// A key or the menu runs this while the window is being updated, so act on it once that is done.
			if let Some(window) = cx.active_window() {
				cx.defer(move |cx| {
					window.update(cx, |_, window, _| window.minimize_window()).ok();
				});
			}
		},
	},
	CloseWindow {
		id: "window.close",
		name: "Close Window",
		key: Some("cmd-w"),
		menu: Some(MenuGroup::Window),
		os_action: None,
		enabled: |cx| cx.active_window().is_some(),
		perform: |cx| {
			// A key or the menu runs this while the window is being updated, so act on it once that is done.
			if let Some(window) = cx.active_window() {
				cx.defer(move |cx| {
					window.update(cx, |_, window, _| window.remove_window()).ok();
				});
			}
		},
	},
	KeyboardShortcuts {
		id: "help.keyboard_shortcuts",
		name: "Keyboard Shortcuts",
		key: Some("?"),
		also: &["cmd-/"],
		menu: Some(MenuGroup::Help),
		os_action: None,
		enabled: |cx| crate::shell::active_shell(cx).is_some(),
		perform: |cx| with_shell(cx, crate::shortcuts::toggle),
	},
	OpenLogFile {
		id: "help.open_log_file",
		name: "Open Log File",
		key: None,
		menu: Some(MenuGroup::Help),
		os_action: None,
		enabled: always,
		perform: crate::open_log_file,
	},
}

/// The command with this id.
pub fn find(id: &str) -> Option<&'static Command> {
	COMMANDS.iter().find(|command| command.id == id)
}

/// Whether a key types a character (no ⌘, ⌃ or ⌥ on its first keystroke): such a key is the field's while a
/// text field has the focus.
pub fn types_in_a_field(key: &str) -> bool {
	let first = key.split(' ').next().unwrap_or_default();
	!first.split('-').any(|part| matches!(part, "cmd" | "ctrl" | "alt" | "fn"))
}

/// The context predicate a command's key binding is loaded with: its view's context, and for a key that types,
/// never inside a text field.
pub fn binding_context(command: &Command, key: &str) -> Option<String> {
	let field = types_in_a_field(key);
	match (command.context, field) {
		(Some(context), true) => Some(format!("{context} && !{}", crate::text_field::CONTEXT)),
		(Some(context), false) => Some(context.to_string()),
		(None, true) => Some(format!("!{}", crate::text_field::CONTEXT)),
		(None, false) => None,
	}
}

/// Whether the palette lists a command where the focus was (`contexts`, outermost first): it has no view of its
/// own, or that view is among them.
pub fn applies_in(command: &Command, contexts: &[KeyContext]) -> bool {
	match command.context {
		None => true,
		Some(context) => KeyBindingContextPredicate::parse(context)
			.is_ok_and(|predicate| predicate.depth_of(contexts).is_some_and(|depth| depth > 0)),
	}
}

/// How well a command's name answers what was typed in the palette (higher is better), or None when it does not:
/// the name starting with it beats a word starting with it, which beats it anywhere, which beats its letters in
/// order (`gtin` finds "Go to Inbox"). Case is ignored; spaces in the query are skipped.
pub fn rank(query: &str, name: &str) -> Option<u32> {
	let query: String = query.trim().to_lowercase();
	if query.is_empty() {
		return Some(0);
	}
	let name = name.to_lowercase();
	if name.starts_with(&query) {
		return Some(400 - name.len().min(100) as u32);
	}
	if name.split(' ').any(|word| word.starts_with(&query)) {
		return Some(300 - name.len().min(100) as u32);
	}
	if name.contains(&query) {
		return Some(200 - name.len().min(100) as u32);
	}
	// Each letter in order; letters at word starts count more.
	let mut score = 0u32;
	let mut letters = name.char_indices().peekable();
	let mut previous = ' ';
	for wanted in query.chars().filter(|character| !character.is_whitespace()) {
		loop {
			let (_, character) = letters.next()?;
			let at_start = previous == ' ';
			previous = character;
			if character == wanted {
				score += if at_start { 3 } else { 1 };
				break;
			}
		}
	}
	Some(score.min(99))
}

/// Registers every command's handler and key binding, and builds the menu bar. Call once at start.
pub fn install(cx: &mut App) {
	register_handlers(cx);
	let mut bindings = Vec::new();
	for command in COMMANDS {
		for key in command.keys() {
			let context = binding_context(command, key).map(|context| {
				Rc::new(KeyBindingContextPredicate::parse(&context).expect("a context predicate parses"))
			});
			match KeyBinding::load(key, (command.action)(), context, false, None, cx) {
				Ok(binding) => bindings.push(binding),
				Err(error) => eprintln!("[kite] the key {key} of {} does not parse: {error:?}", command.id),
			}
		}
	}
	cx.bind_keys(bindings);
	refresh_menus(cx);
}

/// Rebuilds the menu bar, so each item's enabled state is current.
pub fn refresh_menus(cx: &mut App) {
	let menus: Vec<Menu> = MenuGroup::ALL
		.into_iter()
		.map(|group| Menu {
			name: group.title().into(),
			items: COMMANDS
				.iter()
				.filter(|command| command.menu == Some(group))
				.map(|command| MenuItem::Action {
					name: command.name.into(),
					action: (command.action)(),
					os_action: command.os_action,
					checked: command.checked.is_some_and(|checked| checked(cx)),
					disabled: !command.is_enabled(cx),
				})
				.collect(),
			disabled: false,
		})
		.collect();
	cx.set_menus(menus);
}

/// A key binding the Mac way: `cmd-shift-l` is `⇧⌘L`, modifiers in Apple's order (⌃⌥⇧⌘), then the key.
pub fn key_label(key: &str) -> String {
	if key.contains(' ') {
		return key.split(' ').map(key_label).collect::<Vec<_>>().join(" ");
	}
	let mut modifiers = [false; 4];
	let mut last = "";
	for part in key.split('-') {
		match part {
			"ctrl" => modifiers[0] = true,
			"alt" => modifiers[1] = true,
			"shift" => modifiers[2] = true,
			"cmd" => modifiers[3] = true,
			other => last = other,
		}
	}
	let mut label: String =
		["⌃", "⌥", "⇧", "⌘"].iter().zip(modifiers).filter(|(_, on)| *on).map(|(symbol, _)| *symbol).collect();
	label += &match last {
		"enter" => "↩".to_string(),
		"escape" => "⎋".to_string(),
		"backspace" => "⌫".to_string(),
		"delete" => "⌦".to_string(),
		"tab" => "⇥".to_string(),
		"space" => "Space".to_string(),
		"up" => "↑".to_string(),
		"down" => "↓".to_string(),
		"left" => "←".to_string(),
		"right" => "→".to_string(),
		other => other.to_uppercase(),
	};
	label
}

#[cfg(test)]
mod tests {
	use super::*;

	#[test]
	fn ids_are_unique_and_dotted() {
		for (index, command) in COMMANDS.iter().enumerate() {
			assert!(command.id.contains('.'), "{}", command.id);
			assert!(COMMANDS[..index].iter().all(|other| other.id != command.id), "{} twice", command.id);
			assert!(find(command.id).is_some_and(|found| std::ptr::eq(found, command)));
		}
	}

	#[test]
	fn keys_are_unique_and_parse() {
		let mut seen: Vec<(&str, Option<&str>)> = Vec::new();
		for command in COMMANDS {
			for key in command.keys() {
				for stroke in key.split(' ') {
					assert!(gpui::Keystroke::parse(stroke).is_ok(), "{} has key {key}", command.id);
				}
				assert!(!seen.contains(&(key, command.context)), "{key} is bound twice in one context");
				seen.push((key, command.context));
			}
		}
	}

	#[test]
	fn every_action_belongs_to_its_command() {
		for command in COMMANDS {
			let action = (command.action)();
			assert!(action.name().starts_with("kite::"), "{}", action.name());
		}
	}

	#[test]
	fn bare_keys_never_fire_in_a_field_and_commands_list_by_view() {
		use gpui::Keymap;
		actions!(registry_test, [Probe]);
		let bindings: Vec<KeyBinding> = COMMANDS
			.iter()
			.flat_map(|command| {
				command.keys().map(|key| KeyBinding::new(key, Probe, binding_context(command, key).as_deref()))
			})
			.collect();
		let keymap = Keymap::new(bindings);
		let stack = |names: &[&str]| -> Vec<KeyContext> {
			names.iter().map(|name| KeyContext::parse(name).expect("a context")).collect()
		};
		let mail = stack(&["Kite", "Mail"]);
		let field = stack(&["Kite", "Mail", crate::text_field::CONTEXT]);
		// (how many bindings match, whether more keys could still complete one)
		let keys = |input: &'static str, contexts: &[KeyContext]| -> (usize, bool) {
			let strokes: Vec<gpui::Keystroke> =
				input.split(' ').map(|stroke| gpui::Keystroke::parse(stroke).expect("a keystroke")).collect();
			let (bindings, pending) = keymap.bindings_for_input(&strokes, contexts);
			(bindings.len(), pending)
		};
		assert_eq!(keys("j", &mail).0, 1, "j moves in the list");
		assert!(keys("j", &field).0 == 0, "j types in the search field");
		assert!(keys("/", &field).0 == 0);
		assert!(!keys("g", &field).1, "g is not the start of a sequence in a field");
		assert_eq!(keys("g i", &mail).0, 1);
		assert_eq!(keys("cmd-r", &field).0, 1, "⌘R works from the field too");
		let next = find("mail.next").expect("next");
		assert!(applies_in(next, &field) && applies_in(next, &mail));
		assert!(!applies_in(next, &stack(&["Kite"])), "not where there is no mail");
		assert!(applies_in(find("app.quit").expect("quit"), &[]));
		// The Agenda's keys apply in it alone; ⌘1, ⌘2 and `g c` everywhere but a field (where `g` types).
		let calendar = stack(&["Kite", crate::calendar_view::CONTEXT]);
		let calendar_field = stack(&["Kite", crate::calendar_view::CONTEXT, crate::text_field::CONTEXT]);
		assert_eq!(keys("j", &calendar).0, 1, "j moves the period");
		assert_eq!(keys("right", &calendar).0, 1, "so does →");
		assert_eq!(keys("t", &mail).0, 0, "t is the Agenda's");
		assert_eq!(keys("t", &calendar_field).0, 0);
		assert_eq!(keys("g c", &mail).0, 1);
		assert_eq!(keys("g c", &calendar).0, 1);
		assert_eq!(keys("g c", &calendar_field).0, 0);
		assert_eq!(keys("cmd-2", &mail).0, 1);
		assert_eq!(keys("cmd-1", &calendar_field).0, 1);
		assert_eq!(keys("cmd-r", &calendar).0, 1, "⌘R checks the calendar there");
		assert_eq!(keys("c", &calendar).0, 1, "c makes an event in the Agenda");
		assert_eq!(keys("c", &calendar_field).0, 0, "and types in its fields");
		let editor = stack(&["Kite", crate::calendar_view::CONTEXT, crate::calendar_edit::CONTEXT]);
		assert_eq!(keys("backspace", &calendar).0, 1);
		assert!(applies_in(find("calendar.undo").expect("undo"), &editor));
		let today = find("calendar.today").expect("today");
		assert!(applies_in(today, &calendar) && !applies_in(today, &mail));
		assert_eq!(find("calendar.previous").expect("previous").keys().collect::<Vec<_>>(), ["k", "left"]);
		// Triage keys act in mail alone, and type in its search field; ⌘Z undoes mail there and calendar changes in
		// the Agenda.
		for key in ["e", "y", "#", "!", "s", "shift-i", "shift-u", "v", "backspace", "g !", "g x"] {
			assert_eq!(keys(key, &mail).0, 1, "{key} in mail");
			assert_eq!(keys(key, &field).0, 0, "{key} types in the field");
		}
		for key in ["e", "#", "!", "s", "shift-u", "v", "g x"] {
			assert_eq!(keys(key, &calendar).0, 0, "{key} is not the Agenda's");
		}
		assert_eq!(keys("cmd-z", &mail).0, 1);
		assert_eq!(keys("cmd-z", &calendar).0, 1);
		assert!(!applies_in(find("mail.undo").expect("undo"), &calendar));
		// Delete Forever has no key, as on the web; the question it asks takes Return and Escape before the list.
		assert_eq!(find("mail.delete_forever").expect("delete forever").key, None);
		let question = stack(&["Kite", "Mail", crate::mail::CONFIRM_CONTEXT]);
		for key in ["enter", "escape"] {
			let strokes = [gpui::Keystroke::parse(key).expect("a keystroke")];
			let (found, _) = keymap.bindings_for_input(&strokes, &question);
			let first = found.first().and_then(|binding| binding.predicate()).map(|predicate| predicate.to_string());
			let answers = first.is_some_and(|predicate| predicate.starts_with(crate::mail::CONFIRM_CONTEXT));
			assert!(answers, "{key} answers the question");
			assert_eq!(keys(key, &mail).0, 1, "{key} is the list's alone without a question");
		}
		// Drive's keys apply in it alone, as in Finder; ⌘3 and `g f` everywhere but a field.
		let drive = stack(&["Kite", crate::drive_view::CONTEXT]);
		let drive_field = stack(&["Kite", crate::drive_view::CONTEXT, crate::text_field::CONTEXT]);
		assert_eq!(keys("space", &drive).0, 1, "Space is Quick Look");
		assert_eq!(keys("space", &drive_field).0, 0, "and types in the search field");
		assert_eq!(keys("space", &mail).0, 0);
		assert_eq!(keys("cmd-down", &drive).0, 1);
		assert_eq!(keys("cmd-up", &drive).0, 1);
		assert_eq!(keys("cmd-up", &calendar).0, 0);
		assert_eq!(keys("g f", &mail).0, 1);
		assert_eq!(keys("g f", &calendar).0, 1);
		assert_eq!(keys("g f", &drive).0, 1);
		assert_eq!(keys("g f", &drive_field).0, 0);
		assert_eq!(keys("cmd-3", &calendar_field).0, 1);
		assert_eq!(keys("cmd-r", &drive).0, 1, "⌘R checks Drive there");
		assert_eq!(keys("j", &drive).0, 1);
		// Save to Drive is the reader's: ⌃⌘S in mail (from its search field too), not in Drive or the Agenda.
		assert_eq!(keys("ctrl-cmd-s", &mail).0, 1);
		assert_eq!(keys("ctrl-cmd-s", &field).0, 1);
		assert_eq!(keys("ctrl-cmd-s", &drive).0, 0);
		assert_eq!(keys("ctrl-cmd-s", &calendar).0, 0);
		let save = find("mail.save_attachments_to_drive").expect("save to drive");
		assert_eq!(save.menu, Some(MenuGroup::Mailbox));
		let quick_look = find("drive.quick_look").expect("Quick Look");
		assert!(applies_in(quick_look, &drive) && !applies_in(quick_look, &calendar));
		// Writing: ↩ renames, as in Finder, but never from a field (the rename field's own ↩ ends the name); ⌘⌫ and
		// ⌘Z are the field's while one has the focus (the deepest context wins).
		assert_eq!(keys("enter", &drive).0, 1, "↩ renames");
		// Which command a key runs where (one at most), and whether the field's own binding comes first in a field.
		let command_for = |key: &str, contexts: &[KeyContext]| {
			let matching: Vec<&str> = COMMANDS
				.iter()
				.filter(|command| command.keys().any(|bound| bound == key) && applies_in(command, contexts))
				.map(|command| command.id)
				.collect();
			assert!(matching.len() <= 1, "{key}: {matching:?}");
			matching.first().copied()
		};
		actions!(registry_test, [FieldProbe]);
		let mut with_field: Vec<KeyBinding> = COMMANDS
			.iter()
			.flat_map(|command| {
				command.keys().map(|key| KeyBinding::new(key, Probe, binding_context(command, key).as_deref()))
			})
			.collect();
		// The field's own keys among these (text_field.rs binds them in its context).
		for key in ["enter", "cmd-backspace", "cmd-z"] {
			with_field.push(KeyBinding::new(key, FieldProbe, Some(crate::text_field::CONTEXT)));
		}
		let with_field = Keymap::new(with_field);
		let field_first = |key: &'static str, contexts: &[KeyContext]| {
			let strokes = [gpui::Keystroke::parse(key).expect("a keystroke")];
			with_field
				.bindings_for_input(&strokes, contexts)
				.0
				.first()
				.is_some_and(|binding| binding.action().partial_eq(&FieldProbe))
		};
		assert_eq!(command_for("enter", &drive), Some("drive.rename"));
		assert!(field_first("enter", &drive_field), "↩ in a field is the field's");
		assert_eq!(command_for("cmd-backspace", &drive), Some("drive.move_to_trash"));
		assert!(field_first("cmd-backspace", &drive_field), "⌘⌫ in a field deletes text");
		assert!(!field_first("cmd-backspace", &drive));
		assert_eq!(command_for("cmd-z", &drive), Some("drive.undo"));
		assert!(field_first("cmd-z", &drive_field), "⌘Z in a field undoes typing");
		assert_eq!(command_for("cmd-z", &calendar), Some("calendar.undo"), "each module undoes its own");
		assert_eq!(command_for("alt-cmd-backspace", &drive), Some("drive.delete_forever"));
		assert_eq!(keys("cmd-shift-n", &mail).0, 0, "New Folder is Drive's alone");
		for id in ["drive.new_folder", "drive.upload", "drive.move_to", "drive.share", "drive.copy_link", "drive.undo"]
		{
			let command = find(id).expect(id);
			assert!(applies_in(command, &drive) && !applies_in(command, &mail), "{id}");
		}
	}

	#[test]
	fn the_palette_ranks_names() {
		assert!(rank("go", "Go to Inbox") > rank("go", "Check for Mail"));
		assert!(rank("inb", "Go to Inbox") > rank("gtin", "Go to Inbox"));
		assert!(rank("gtin", "Go to Inbox").is_some());
		assert_eq!(rank("xyz", "Go to Inbox"), None);
		assert_eq!(rank("", "Quit Kite"), Some(0));
		assert!(rank("SENT", "Go to Sent").is_some(), "case is ignored");
		assert!(rank("to s", "Go to Sent") > rank("to s", "Go to Starred"), "a shorter name wins a tie");
	}

	#[test]
	fn keys_read_the_mac_way() {
		assert_eq!(key_label("cmd-q"), "⌘Q");
		assert_eq!(key_label("cmd-shift-l"), "⇧⌘L");
		assert_eq!(key_label("ctrl-alt-cmd-enter"), "⌃⌥⌘↩");
		assert_eq!(key_label("j"), "J");
		assert_eq!(key_label("g i"), "G I");
		assert_eq!(key_label("shift-u"), "⇧U");
		assert_eq!(key_label("#"), "#");
	}
}
