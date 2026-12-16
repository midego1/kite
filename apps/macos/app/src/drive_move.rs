//! Drive's "Move to…" (PLAN.md 7.4, D2): a sheet that walks the folders an item can go into, read from the server
//! (`kite_core::drive::api::DriveApi::folders`, so a folder the cache never read is there too), starting where the
//! item is. "Move Here" is off where the item cannot go: into itself or a folder inside it, where it already is, or a
//! folder the person may only look at. The server checks the rest (an editor moves only within the owner's folders)
//! and its refusal comes back as a toast.
//!
//! Save to Drive (S1, `drive_save.rs`) walks the same folders with [`MovePicker::for_saving`]: from the top of My
//! Drive, through folders of the person's own only (as the web's picker), with "Save Here" and, for a flagged file,
//! the risk warning to accept before it.
//!
//! Everything in it works from the keyboard too ([`sheet_key`]), since Save to Drive starts from one (`⌃⌘S`): ↑ and ↓
//! pick a folder, → (or ⌘↓) opens it, ← (or ⌘↑) goes back up, Space ticks the risk box, Return is "Move Here" or "Save
//! Here", Escape cancels.

use gpui::{
	App, Context, EventEmitter, FocusHandle, Focusable, FontWeight, InteractiveElement as _, IntoElement,
	ParentElement as _, Render, Role, SharedString, StatefulInteractiveElement as _, Styled as _, Task, Window, div,
	prelude::FluentBuilder as _, px,
};
use kite_core::drive::api::{ApiError, DriveApi, Folders};
use kite_core::drive::{Item, Place, View};
use kite_glass::kit::{self, ButtonKind};
use kite_glass::{Depth, Theme};

use crate::drive_view::write::{WriteError, refusal_text, request};
use crate::shell::theme;

/// The key context of the picker.
pub const CONTEXT: &str = "DriveMove";

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum MoveEvent {
	/// Move (or save) it into `parent` (None: the top of My Drive), named `name`.
	Chosen {
		parent: Option<String>,
		name: String,
	},
	Cancel,
}

/// What a key does in a sheet that picks a folder or asks to accept a risk.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum SheetKey {
	Up,
	Down,
	/// Into the folder picked.
	Open,
	/// Back up to the folder above.
	Back,
	/// Ticks or clears "I understand the risk".
	Toggle,
	/// The sheet's default button ("Move Here", "Save Here", "Save Anyway").
	Choose,
	Cancel,
}

/// The key a keystroke is (its key and whether ⌘ is held), or None for one the sheet leaves alone.
pub fn sheet_key(key: &str, command: bool) -> Option<SheetKey> {
	Some(match (key, command) {
		("up", false) => SheetKey::Up,
		("down", false) => SheetKey::Down,
		("right", false) | ("down", true) => SheetKey::Open,
		("left", false) | ("up", true) => SheetKey::Back,
		("space", false) => SheetKey::Toggle,
		("enter", _) => SheetKey::Choose,
		("escape", _) => SheetKey::Cancel,
		_ => return None,
	})
}

/// The folder picked after ↑ or ↓ (`down`) among `count`, from `current`: the first or the last when none was.
pub fn moved_pick(current: Option<usize>, count: usize, down: bool) -> Option<usize> {
	if count == 0 {
		return None;
	}
	Some(match (current, down) {
		(None, true) => 0,
		(None, false) => count - 1,
		(Some(at), true) => (at + 1).min(count - 1),
		(Some(at), false) => at.saturating_sub(1),
	})
}

/// What the folder is picked for.
enum Purpose {
	/// "Move to…" of this item.
	Move(Item),
	/// Save to Drive: the heading, and the risk warning to accept first (None when nothing is flagged).
	Save { heading: String, warning: Option<String>, accepted: bool },
}

pub struct MovePicker {
	api: DriveApi,
	purpose: Purpose,
	focus: FocusHandle,
	/// The folder shown (None: the top of My Drive).
	at: Option<String>,
	listed: Option<Folders>,
	/// The folder picked with ↑ and ↓, by its place in the list.
	picked: Option<usize>,
	problem: Option<String>,
	_reading: Option<Task<()>>,
}

impl EventEmitter<MoveEvent> for MovePicker {}

impl MovePicker {
	pub fn new(api: DriveApi, item: Item, window: &mut Window, cx: &mut Context<Self>) -> MovePicker {
		let focus = cx.focus_handle();
		window.focus(&focus, cx);
		// An item of the person's own starts at the top of My Drive; one shared with them in its folder, the only
		// place it can move about in.
		let at = if item.role == "owner" { None } else { item.parent_id.clone() };
		let purpose = Purpose::Move(item);
		let mut picker =
			MovePicker { api, purpose, focus, at: None, listed: None, picked: None, problem: None, _reading: None };
		picker.go(at, cx);
		picker
	}

	/// Save to Drive: picks a folder of the person's own, from the top of My Drive. `warning`: why what is saved is
	/// flagged, to be accepted before "Save Here" (the web's rule).
	pub fn for_saving(
		api: DriveApi,
		heading: String,
		warning: Option<String>,
		window: &mut Window,
		cx: &mut Context<Self>,
	) -> MovePicker {
		let focus = cx.focus_handle();
		window.focus(&focus, cx);
		let purpose = Purpose::Save { heading, warning, accepted: false };
		let mut picker =
			MovePicker { api, purpose, focus, at: None, listed: None, picked: None, problem: None, _reading: None };
		picker.go(None, cx);
		picker
	}

	/// The risk warning was accepted (Save to Drive): what is flagged goes with it.
	pub fn accepted(&self) -> bool {
		matches!(self.purpose, Purpose::Save { accepted: true, .. })
	}

	/// The item being moved; None when saving.
	fn item(&self) -> Option<&Item> {
		match &self.purpose {
			Purpose::Move(item) => Some(item),
			Purpose::Save { .. } => None,
		}
	}

	fn go(&mut self, at: Option<String>, cx: &mut Context<Self>) {
		self.at = at.clone();
		self.listed = None;
		self.picked = None;
		self.problem = None;
		let place = match &at {
			Some(id) => Place::Folder(id.clone()),
			None => Place::View(View::Mine),
		};
		let answer = request(self.api.clone(), move |api| api.folders(&place), cx);
		self._reading = Some(cx.spawn(async move |this, cx| {
			let result = answer.await.unwrap_or(Err(ApiError::Server(0)));
			this.update(cx, |picker, cx| {
				if picker.at != at {
					return;
				}
				match result {
					Ok(listed) => picker.listed = Some(listed),
					Err(error) => picker.problem = Some(refusal_text(&WriteError::Api(error), "That folder")),
				}
				cx.notify();
			})
			.ok();
		}));
		cx.notify();
	}

	/// Where the item cannot go from here, as the web forbids it, with why; None when "Move Here" (or "Save Here")
	/// may be pressed.
	fn refusal(&self) -> Option<&'static str> {
		let listed = self.listed.as_ref()?;
		match &self.purpose {
			Purpose::Move(item) => {
				if self.at.as_deref() == Some(item.id.as_str()) || listed.path.iter().any(|crumb| crumb.id == item.id) {
					return Some("A folder cannot go into itself.");
				}
				if self.at == item.parent_id && item.trashed_at.is_none() {
					return Some("It is already here.");
				}
			}
			Purpose::Save { warning: Some(_), accepted: false, .. } => {
				return Some("Read the warning above and accept it to save.");
			}
			Purpose::Save { .. } => {}
		}
		if self.at.is_some() && listed.role != "owner" && listed.role != "edit" {
			return Some("You can only look in this folder.");
		}
		None
	}

	fn here_name(&self) -> String {
		match (&self.at, &self.listed) {
			(None, _) => View::Mine.title().to_string(),
			(Some(id), Some(listed)) => listed
				.path
				.iter()
				.find(|crumb| crumb.id == *id)
				.map_or_else(|| "the folder".into(), |crumb| crumb.name.clone()),
			_ => "the folder".into(),
		}
	}

	fn choose(&mut self, cx: &mut Context<Self>) {
		if self.listed.is_none() || self.refusal().is_some() {
			return;
		}
		cx.emit(MoveEvent::Chosen { parent: self.at.clone(), name: self.here_name() });
	}

	fn toggle_accepted(&mut self, cx: &mut Context<Self>) {
		if let Purpose::Save { warning: Some(_), accepted, .. } = &mut self.purpose {
			*accepted = !*accepted;
			cx.notify();
		}
	}

	fn key(&mut self, key: SheetKey, cx: &mut Context<Self>) {
		let folders = self.listed.as_ref().map(|listed| listed.folders.clone()).unwrap_or_default();
		match key {
			SheetKey::Up | SheetKey::Down => {
				self.picked = moved_pick(self.picked, folders.len(), key == SheetKey::Down);
				cx.notify();
			}
			SheetKey::Open => {
				let moving = self.item().map(|item| item.id.clone());
				if let Some(folder) = self.picked.and_then(|at| folders.get(at))
					&& moving.as_deref() != Some(folder.id.as_str())
				{
					self.go(Some(folder.id.clone()), cx);
				}
			}
			SheetKey::Back => {
				if self.at.is_some() {
					let path = self.listed.as_ref().map(|listed| listed.path.clone()).unwrap_or_default();
					let up = path.len().checked_sub(2).map(|at| path[at].id.clone());
					self.go(up, cx);
				}
			}
			SheetKey::Toggle => self.toggle_accepted(cx),
			SheetKey::Choose => self.choose(cx),
			SheetKey::Cancel => cx.emit(MoveEvent::Cancel),
		}
	}

	fn crumbs(&self, theme: &Theme, cx: &mut Context<Self>) -> impl IntoElement {
		let p = &theme.palette;
		let path = self.listed.as_ref().map(|listed| listed.path.clone()).unwrap_or_default();
		let mut crumbs = div()
			.id("drive-move-path")
			.role(Role::Group)
			.aria_label("Path")
			.flex()
			.flex_wrap()
			.gap(px(4.))
			.text_size(px(13.))
			.child(
				div()
					.id("drive-move-root")
					.role(Role::Button)
					.aria_label(View::Mine.title())
					.cursor_pointer()
					.text_color(if self.at.is_none() { p.ink } else { p.ink_2 })
					.child(View::Mine.title())
					.on_click(cx.listener(|picker, _, _, cx| picker.go(None, cx))),
			);
		for (index, crumb) in path.into_iter().enumerate() {
			let id = crumb.id.clone();
			crumbs = crumbs.child(div().text_color(p.ink_2).child("›")).child(
				div()
					.id(("drive-move-crumb", index))
					.role(Role::Button)
					.aria_label(SharedString::from(crumb.name.clone()))
					.cursor_pointer()
					.child(SharedString::from(crumb.name))
					.on_click(cx.listener(move |picker, _, _, cx| picker.go(Some(id.clone()), cx))),
			);
		}
		crumbs
	}
}

impl Focusable for MovePicker {
	fn focus_handle(&self, _: &App) -> FocusHandle {
		self.focus.clone()
	}
}

impl Render for MovePicker {
	fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
		let theme = theme(window, cx);
		let p = &theme.palette;
		let heading = SharedString::from(match &self.purpose {
			Purpose::Move(item) => format!("Move {}", item.name),
			Purpose::Save { heading, .. } => heading.clone(),
		});
		let moving_id = self.item().map(|item| item.id.clone());
		let verb = if self.item().is_some() { "Move Here" } else { "Save Here" };
		let warning = match &self.purpose {
			Purpose::Save { warning: Some(warning), accepted, .. } => Some((warning.clone(), *accepted)),
			_ => None,
		};
		let mut rows = div()
			.id("drive-move-folders")
			.role(Role::List)
			.aria_label("Folders")
			.flex()
			.flex_col()
			.h(px(240.))
			.overflow_y_scroll();
		match (&self.listed, &self.problem) {
			(_, Some(problem)) => {
				rows = rows.child(div().p(px(8.)).text_color(p.ink_2).child(SharedString::from(problem.clone())));
			}
			(None, None) => rows = rows.child(div().p(px(8.)).text_color(p.ink_2).child("Reading folders…")),
			(Some(listed), None) if listed.folders.is_empty() => {
				rows = rows.child(div().p(px(8.)).text_color(p.ink_2).child("No folders here."));
			}
			(Some(listed), None) => {
				for (index, folder) in listed.folders.iter().enumerate() {
					let id = folder.id.clone();
					let moving = moving_id.as_deref() == Some(folder.id.as_str());
					let picked = self.picked == Some(index);
					rows = rows.child(
						div()
							.id(("drive-move-folder", index))
							.role(Role::ListItem)
							.aria_label(SharedString::from(folder.name.clone()))
							.h(px(28.))
							.px(px(8.))
							.flex()
							.items_center()
							.gap(px(8.))
							.rounded(px(theme.metrics.r_ctl))
							.text_size(px(13.))
							.when(!moving, |row| row.cursor_pointer().hover(|row| row.bg(p.row_hover)))
							.when(moving, |row| row.text_color(p.ink_2))
							.when(picked, |row| row.bg(p.row_open))
							.aria_selected(picked)
							.child(div().size(px(12.)).flex_none().rounded(px(3.)).bg(p.kite_a))
							.child(div().min_w_0().truncate().child(SharedString::from(folder.name.clone())))
							.when(!moving, |row| {
								row.on_click(cx.listener(move |picker, _, _, cx| picker.go(Some(id.clone()), cx)))
							}),
					);
				}
			}
		}
		let refusal = self.refusal();
		let hint = match &self.purpose {
			Purpose::Save { warning: Some(_), .. } => {
				"↑ ↓ pick a folder, → opens it, ← goes back, Space ticks the box, Return saves here."
			}
			Purpose::Save { .. } => "↑ ↓ pick a folder, → opens it, ← goes back, Return saves here.",
			Purpose::Move(_) => "↑ ↓ pick a folder, → opens it, ← goes back, Return moves it here.",
		};
		div()
			.id("drive-move")
			.key_context(CONTEXT)
			.track_focus(&self.focus)
			.on_key_down(cx.listener(|picker, event: &gpui::KeyDownEvent, _, cx| {
				let modifiers = &event.keystroke.modifiers;
				if modifiers.control || modifiers.alt || modifiers.shift {
					return;
				}
				if let Some(key) = sheet_key(&event.keystroke.key, modifiers.platform) {
					cx.stop_propagation();
					picker.key(key, cx);
				}
			}))
			.child(
				kit::sheet(&theme, Depth::Float)
					.id("drive-move-sheet")
					.role(Role::Dialog)
					.aria_label(heading.clone())
					.w(px(380.))
					.p(px(18.))
					.flex()
					.flex_col()
					.gap(px(10.))
					.text_color(p.ink)
					.child(div().text_size(px(15.)).font_weight(FontWeight::BOLD).truncate().child(heading))
					.child(self.crumbs(&theme, cx))
					.child(rows)
					.when_some(warning, |sheet, (warning, accepted)| {
						sheet.child(
							div()
								.id("drive-save-warning")
								.role(Role::Group)
								.aria_label("Warning")
								.flex()
								.flex_col()
								.gap(px(6.))
								.p(px(10.))
								.rounded(px(theme.metrics.r_ctl))
								.bg(p.chip)
								.text_size(px(12.))
								.child(div().text_color(p.warn).child(SharedString::from(warning)))
								.child(
									div()
										.id("drive-save-accept")
										.role(Role::CheckBox)
										.aria_label("I understand the risk")
										.aria_toggled(if accepted { gpui::Toggled::True } else { gpui::Toggled::False })
										.flex()
										.items_center()
										.gap(px(6.))
										.cursor_pointer()
										.child(
											div()
												.size(px(14.))
												.flex()
												.items_center()
												.justify_center()
												.rounded(px(3.))
												.border_1()
												.border_color(if accepted { p.kite_a } else { p.edge })
												.when(accepted, |tick| tick.bg(p.kite_a)),
										)
										.child("I understand the risk")
										.on_click(cx.listener(|picker, _, _, cx| picker.toggle_accepted(cx))),
								),
						)
					})
					.when_some(refusal, |sheet, refusal| {
						sheet.child(div().text_size(px(12.)).text_color(p.ink_2).child(refusal))
					})
					.child(div().id("drive-move-keys").text_size(px(11.)).text_color(p.ink_2).child(hint))
					.child(
						div()
							.flex()
							.justify_end()
							.gap(px(8.))
							.child(
								kit::glass_button(&theme, "drive-move-cancel", "Cancel", ButtonKind::Plain)
									.on_click(cx.listener(|_, _, _, cx| cx.emit(MoveEvent::Cancel))),
							)
							.child(
								kit::glass_button(&theme, "drive-move-here", verb, ButtonKind::Primary)
									.when(refusal.is_some() || self.listed.is_none(), |button| button.opacity(0.5))
									.on_click(cx.listener(|picker, _, _, cx| picker.choose(cx))),
							),
					),
			)
	}
}

#[cfg(test)]
mod tests {
	use super::*;

	#[test]
	fn the_picker_works_from_the_keyboard() {
		assert_eq!(sheet_key("down", false), Some(SheetKey::Down));
		assert_eq!(sheet_key("up", false), Some(SheetKey::Up));
		assert_eq!(sheet_key("right", false), Some(SheetKey::Open));
		assert_eq!(sheet_key("down", true), Some(SheetKey::Open), "⌘↓, as in Finder");
		assert_eq!(sheet_key("left", false), Some(SheetKey::Back));
		assert_eq!(sheet_key("up", true), Some(SheetKey::Back), "⌘↑");
		assert_eq!(sheet_key("space", false), Some(SheetKey::Toggle), "ticks the risk box");
		assert_eq!(sheet_key("enter", false), Some(SheetKey::Choose), "Save Here");
		assert_eq!(sheet_key("escape", false), Some(SheetKey::Cancel));
		assert_eq!(sheet_key("s", false), None);
		assert_eq!(sheet_key("space", true), None);

		assert_eq!(moved_pick(None, 3, true), Some(0), "↓ picks the first");
		assert_eq!(moved_pick(None, 3, false), Some(2), "↑ the last");
		assert_eq!(moved_pick(Some(0), 3, true), Some(1));
		assert_eq!(moved_pick(Some(2), 3, true), Some(2), "stays at the end");
		assert_eq!(moved_pick(Some(0), 3, false), Some(0), "and at the top");
		assert_eq!(moved_pick(None, 0, true), None, "nothing to pick");
	}
}
