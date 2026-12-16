//! The keyboard shortcuts sheet (`?` or `⌘/`, Help > Keyboard Shortcuts; PLAN.md 3.1): every key of the command
//! registry (`commands.rs`), so it never lists a key that does nothing or misses one. Grouped by where a key works
//! (everywhere, then mail, the Agenda and Drive while those modules are on), each command once with all its keys;
//! a key sequence reads "G then I". A command of a module that is off, or one whose scope this sign-in was not
//! granted (`Command::scope`), is left out. Escape, `?` or `⌘/` again closes it; while another sheet is open (a
//! Save to Drive choice half made), `?` leaves it alone.

use gpui::{
	App, AppContext as _, Context, EventEmitter, FocusHandle, Focusable, FontWeight, InteractiveElement as _,
	IntoElement, ParentElement as _, Render, Role, ScrollHandle, SharedString, StatefulInteractiveElement as _,
	Styled as _, Window, div, px,
};
use kite_glass::{Depth, kit};

use crate::commands::{COMMANDS, key_label};
use crate::shell::{SheetClosed, Shell, theme};

/// What a single key does, said once: the sheet's own words above the list.
pub const NOTE: &str = "Keys without ⌘ work while you are not typing in a field.";

/// One group of the sheet.
#[derive(Debug, PartialEq)]
pub struct Group {
	pub title: &'static str,
	pub rows: Vec<Row>,
}

/// One command and its keys, each a list of keystrokes as shown (`["G", "I"]` for `g i`).
#[derive(Debug, PartialEq)]
pub struct Row {
	pub id: &'static str,
	pub name: &'static str,
	pub keys: Vec<Vec<String>>,
}

impl Row {
	/// As VoiceOver says it: "Go to Inbox: G then I".
	pub fn spoken(&self) -> String {
		let keys: Vec<String> = self.keys.iter().map(|strokes| strokes.join(" then ")).collect();
		format!("{}: {}", self.name, keys.join(", or "))
	}
}

/// Where a command's key works, as the sheet titles it.
fn group_of(context: Option<&str>) -> &'static str {
	match context {
		None => "Everywhere",
		Some(context) if context == crate::mail::CONTEXT || context == crate::mail::CONFIRM_CONTEXT => "Mail",
		Some(context) if context == crate::calendar_view::CONTEXT => "Calendar",
		Some(context) if context == crate::drive_view::CONTEXT => "Drive",
		Some(_) => "Other",
	}
}

const ORDER: [&str; 5] = ["Everywhere", "Mail", "Calendar", "Drive", "Other"];

/// The module a command belongs to, by its id (`calendar.today`), or None for mail and the app.
fn module_of(id: &str) -> Option<&'static str> {
	if id.starts_with("calendar.") {
		Some(kite_core::calendar::NAME)
	} else if id.starts_with("drive.") {
		Some(kite_core::drive::NAME)
	} else {
		None
	}
}

/// The sheet's groups: every command with a key, a module's only while `module_on` says it is on, and one that needs
/// a scope only while `granted` says the sign-in has it.
pub fn groups(module_on: impl Fn(&str) -> bool, granted: impl Fn(&str) -> bool) -> Vec<Group> {
	let mut groups: Vec<Group> = ORDER.iter().map(|title| Group { title, rows: Vec::new() }).collect();
	for command in COMMANDS {
		let module = command.module.or_else(|| module_of(command.id));
		if command.key.is_none()
			|| module.is_some_and(|module| !module_on(module))
			|| command.scope.is_some_and(|scope| !granted(scope))
		{
			continue;
		}
		let keys = command.keys().map(|key| key.split(' ').map(key_label).collect()).collect();
		let title = group_of(command.context);
		if let Some(group) = groups.iter_mut().find(|group| group.title == title) {
			group.rows.push(Row { id: command.id, name: command.name, keys });
		}
	}
	groups.retain(|group| !group.rows.is_empty());
	groups
}

/// `?` and `⌘/`: shows the sheet, or closes it when it is the one shown. Another sheet stays as it is: the key never
/// throws away a choice being made there.
pub fn toggle(shell: &mut Shell, window: &mut Window, cx: &mut Context<Shell>) {
	if shell.sheet_is::<ShortcutsSheet>() {
		shell.close_sheet(window, cx);
		return;
	}
	if shell.has_sheet() {
		return;
	}
	let groups = groups(|module| crate::shell::module_available(cx, module), |scope| shell.granted(scope));
	let sheet = cx.new(|cx| ShortcutsSheet::new(groups, window, cx));
	shell.show_sheet(sheet, window, cx);
}

pub struct ShortcutsSheet {
	groups: Vec<Group>,
	focus: FocusHandle,
	scroll: ScrollHandle,
}

impl EventEmitter<SheetClosed> for ShortcutsSheet {}

impl ShortcutsSheet {
	fn new(groups: Vec<Group>, window: &mut Window, cx: &mut Context<Self>) -> ShortcutsSheet {
		let focus = cx.focus_handle();
		window.focus(&focus, cx);
		ShortcutsSheet { groups, focus, scroll: ScrollHandle::new() }
	}

	/// ↑, ↓, Page Up and Page Down scroll the list (the sheet has no rows to choose).
	fn scroll_by(&self, lines: f32) {
		let mut offset = self.scroll.offset();
		let most = self.scroll.max_offset().y;
		offset.y = (offset.y - px(lines * 28.)).clamp(-most, px(0.));
		self.scroll.set_offset(offset);
	}
}

impl Focusable for ShortcutsSheet {
	fn focus_handle(&self, _: &App) -> FocusHandle {
		self.focus.clone()
	}
}

impl Render for ShortcutsSheet {
	fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
		let theme = theme(window, cx);
		let p = &theme.palette;
		let mut list = div()
			.id("shortcuts-list")
			.track_scroll(&self.scroll)
			.overflow_y_scroll()
			.flex_1()
			.min_h_0()
			.flex()
			.flex_col()
			.gap(px(14.));
		for (index, group) in self.groups.iter().enumerate() {
			let mut rows = div()
				.id(("shortcuts-group", index))
				.role(Role::List)
				.aria_label(group.title)
				.flex()
				.flex_col()
				.gap(px(2.));
			for (row_index, row) in group.rows.iter().enumerate() {
				let mut caps =
					div().flex_none().flex().items_center().gap(px(4.)).text_size(px(11.)).text_color(p.ink_2);
				for (key_index, strokes) in row.keys.iter().enumerate() {
					if key_index > 0 {
						caps = caps.child("or");
					}
					for (stroke_index, stroke) in strokes.iter().enumerate() {
						if stroke_index > 0 {
							caps = caps.child("then");
						}
						caps = caps.child(kit::key_cap(&theme, SharedString::from(stroke.clone())));
					}
				}
				rows = rows.child(
					div()
						.id(("shortcut", index * 1000 + row_index))
						.role(Role::ListItem)
						.aria_label(SharedString::from(row.spoken()))
						.h(px(28.))
						.flex()
						.items_center()
						.gap(px(12.))
						.child(div().flex_1().min_w_0().truncate().text_color(p.ink).child(row.name))
						.child(caps),
				);
			}
			list = list.child(
				div()
					.flex()
					.flex_col()
					.gap(px(4.))
					.child(
						div()
							.text_size(px(12.))
							.font_weight(FontWeight::SEMIBOLD)
							.text_color(p.ink_2)
							.child(group.title),
					)
					.child(rows),
			);
		}
		div()
			.track_focus(&self.focus)
			.on_key_down(cx.listener(|sheet, event: &gpui::KeyDownEvent, _, cx| {
				let lines = match event.keystroke.key.as_str() {
					"up" => 1.,
					"down" => -1.,
					"pageup" => 12.,
					"pagedown" => -12.,
					_ => return,
				};
				sheet.scroll_by(lines);
				cx.stop_propagation();
				cx.notify();
			}))
			.child(
				kit::sheet(&theme, Depth::Float)
					.id("shortcuts")
					.role(Role::Dialog)
					.aria_label("Keyboard Shortcuts")
					.w(px(520.))
					.h(window.viewport_size().height - px(96.))
					.max_h(px(720.))
					.p(px(18.))
					.flex()
					.flex_col()
					.gap(px(10.))
					.text_size(px(13.))
					.child(
						div()
							.flex()
							.items_center()
							.child(
								div()
									.flex_1()
									.text_size(px(15.))
									.font_weight(FontWeight::BOLD)
									.text_color(p.ink)
									.child("Keyboard Shortcuts"),
							)
							.child(
								kit::glass_button(&theme, "shortcuts-close", "Close", kit::ButtonKind::Plain)
									.on_click(cx.listener(|_, _, _, cx| cx.emit(SheetClosed))),
							),
					)
					.child(div().text_size(px(12.)).text_color(p.ink_2).child(NOTE))
					.child(list),
			)
	}
}

#[cfg(test)]
mod tests {
	use super::*;

	#[test]
	fn every_key_is_listed_once_in_its_group() {
		let all = groups(|_| true, |_| true);
		let titles: Vec<&str> = all.iter().map(|group| group.title).collect();
		assert_eq!(titles, ["Everywhere", "Mail", "Calendar", "Drive"]);
		let listed: Vec<&str> = all.iter().flat_map(|group| group.rows.iter().map(|row| row.id)).collect();
		let keyed: Vec<&str> =
			COMMANDS.iter().filter(|command| command.key.is_some()).map(|command| command.id).collect();
		assert_eq!(listed.len(), keyed.len());
		assert!(keyed.iter().all(|id| listed.contains(id)));
		let row = |id: &str| all.iter().flat_map(|group| &group.rows).find(|row| row.id == id).unwrap();
		assert_eq!(row("mail.go_inbox").spoken(), "Go to Inbox: G then I");
		assert_eq!(row("help.keyboard_shortcuts").keys, vec![vec!["?".to_string()], vec!["⌘/".to_string()]]);
		assert!(all[1].rows.iter().any(|row| row.id == "mail.archive"), "mail's keys are under Mail");
	}

	#[test]
	fn a_module_that_is_off_lists_no_keys() {
		let mail_only = groups(|_| false, |_| true);
		let titles: Vec<&str> = mail_only.iter().map(|group| group.title).collect();
		assert_eq!(titles, ["Everywhere", "Mail"]);
		let everywhere = &mail_only[0].rows;
		assert!(everywhere.iter().all(|row| !row.id.starts_with("calendar.") && !row.id.starts_with("drive.")));
		let mail = &mail_only[1].rows;
		assert!(mail.iter().all(|row| row.id != "mail.save_attachments_to_drive"), "Save to Drive is Drive's");
	}

	#[test]
	fn a_scope_not_granted_lists_no_key_that_needs_it() {
		let ids = |granted: &[&str]| -> Vec<&'static str> {
			groups(|_| true, |scope| granted.contains(&scope))
				.into_iter()
				.flat_map(|group| group.rows.into_iter().map(|row| row.id))
				.collect()
		};
		let reading = ids(&[]);
		for writes in ["calendar.new", "calendar.edit", "calendar.delete", "drive.new_folder", "drive.upload"] {
			assert!(!reading.contains(&writes), "{writes} needs its write scope");
		}
		assert!(!reading.contains(&"mail.save_attachments_to_drive"));
		// Without mail:organize the mail is read-only (sync sets read_only), so no key that files or flags it is listed.
		let organizing = [
			"mail.archive",
			"mail.delete",
			"mail.spam",
			"mail.star",
			"mail.mark_read",
			"mail.mark_unread",
			"mail.move",
		];
		for organizes in organizing {
			assert!(!reading.contains(&organizes), "{organizes} needs mail:organize");
		}
		assert!(reading.contains(&"calendar.today") && reading.contains(&"drive.my_drive"), "reading stays");
		assert!(reading.contains(&"mail.reply") && reading.contains(&"mail.next"), "reading mail stays");
		let writing = ids(&[
			kite_core::oauth::CALENDAR_WRITE_SCOPE,
			kite_core::drive::api::WRITE_SCOPE,
			kite_core::oauth::ORGANIZE_SCOPE,
		]);
		assert!(writing.contains(&"calendar.new") && writing.contains(&"mail.save_attachments_to_drive"));
		for organizes in organizing {
			assert!(writing.contains(&organizes), "{organizes} is listed with mail:organize");
		}
	}
}
