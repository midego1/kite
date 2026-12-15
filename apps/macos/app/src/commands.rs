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
	Action, App, KeyBinding, KeyBindingContextPredicate, KeyContext, Menu, MenuItem, NativeView, OsAction, actions,
};
use kite_core::models::{Folder, ListKind};

/// The menu a command is listed in, in the menu bar's order.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum MenuGroup {
	App,
	View,
	Mailbox,
	Window,
}

impl MenuGroup {
	const ALL: [MenuGroup; 4] = [MenuGroup::App, MenuGroup::View, MenuGroup::Mailbox, MenuGroup::Window];

	fn title(self) -> &'static str {
		match self {
			MenuGroup::App => "Kite",
			MenuGroup::View => "View",
			MenuGroup::Mailbox => "Mailbox",
			MenuGroup::Window => "Window",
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
	/// The key context its key applies in (`Mail`), or None for everywhere.
	pub context: Option<&'static str>,
	pub menu: Option<MenuGroup>,
	/// The macOS standard action it stands for (Undo, Copy, ...), so text fields get it too.
	pub os_action: Option<OsAction>,
	/// A fresh copy of its GPUI action.
	pub action: fn() -> Box<dyn Action>,
	/// Whether it can run now. A disabled command is greyed in the menu, skipped by its key and (later) the palette.
	pub enabled: fn(&App) -> bool,
	/// What it does.
	pub perform: fn(&mut App),
}

impl Command {
	pub fn is_enabled(&self, cx: &App) -> bool {
		(self.enabled)(cx)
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
		$(context: $context:expr,)?
		menu: $menu:expr,
		os_action: $os:expr,
		enabled: $enabled:expr,
		perform: $perform:expr $(,)?
	}),* $(,)?) => {
		actions!(kite, [$($action),*]);

		pub static COMMANDS: &[Command] = &[$(Command {
			id: $id,
			name: $name,
			key: $key,
			context: commands!(@context $($context)?),
			menu: $menu,
			os_action: $os,
			action: || Box::new($action),
			enabled: $enabled,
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
	(@context) => { None };
	(@context $context:expr) => { Some($context) };
}

fn has_mail(cx: &App) -> bool {
	crate::mail::state(cx).is_some()
}

/// The mail view lists something.
fn has_rows(cx: &App) -> bool {
	crate::mail::state(cx).is_some_and(|state| state.rows > 0)
}

/// A conversation is open in the reader.
fn reader_open(cx: &App) -> bool {
	crate::mail::state(cx).is_some_and(|state| state.reader_open)
}

/// Shows a mail list (the `g` keys).
fn go(cx: &mut App, list: ListKind) {
	let Some(shell) = crate::shell::active_shell(cx) else { return };
	cx.defer(move |cx| shell.update(cx, |shell, cx| shell.show_list(list, cx)));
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
		enabled: |cx| crate::mail::state(cx).is_some_and(|state| state.remote_images),
		perform: |cx| crate::mail::with_mail(cx, |mail, window, cx| mail.load_images(window, cx)),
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
pub fn binding_context(command: &Command) -> Option<String> {
	let field = command.key.is_some_and(types_in_a_field);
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
		if let Some(key) = command.key {
			let context = binding_context(command).map(|context| {
				Rc::new(KeyBindingContextPredicate::parse(&context).expect("a context predicate parses"))
			});
			match KeyBinding::load(key, (command.action)(), context, false, None, cx) {
				Ok(binding) => bindings.push(binding),
				Err(error) => eprintln!("[kite] the key of {} does not parse: {error:?}", command.id),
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
					checked: false,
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
		for (index, command) in COMMANDS.iter().enumerate() {
			let Some(key) = command.key else { continue };
			for stroke in key.split(' ') {
				assert!(gpui::Keystroke::parse(stroke).is_ok(), "{} has key {key}", command.id);
			}
			assert!(
				COMMANDS[..index].iter().all(|other| other.key != Some(key) || other.context != command.context),
				"{key} is bound twice in one context"
			);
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
			.filter_map(|command| Some(KeyBinding::new(command.key?, Probe, binding_context(command).as_deref())))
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
	}
}
