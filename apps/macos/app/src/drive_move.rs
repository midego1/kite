//! Drive's "Move to…" (PLAN.md 7.4, D2): a sheet that walks the folders an item can go into, read from the server
//! (`kite_core::drive::api::DriveApi::folders`, so a folder the cache never read is there too), starting where the
//! item is. "Move Here" is off where the item cannot go: into itself or a folder inside it, where it already is, or a
//! folder the person may only look at. The server checks the rest (an editor moves only within the owner's folders)
//! and its refusal comes back as a toast.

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
	/// Move it into `parent` (None: the top of My Drive), named `name`.
	Chosen {
		parent: Option<String>,
		name: String,
	},
	Cancel,
}

pub struct MovePicker {
	api: DriveApi,
	item: Item,
	focus: FocusHandle,
	/// The folder shown (None: the top of My Drive).
	at: Option<String>,
	listed: Option<Folders>,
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
		let mut picker = MovePicker { api, item, focus, at: None, listed: None, problem: None, _reading: None };
		picker.go(at, cx);
		picker
	}

	fn go(&mut self, at: Option<String>, cx: &mut Context<Self>) {
		self.at = at.clone();
		self.listed = None;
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

	/// Where the item cannot go from here, as the web forbids it, with why; None when "Move Here" may be pressed.
	fn refusal(&self) -> Option<&'static str> {
		let listed = self.listed.as_ref()?;
		if self.at.as_deref() == Some(self.item.id.as_str()) || listed.path.iter().any(|crumb| crumb.id == self.item.id)
		{
			return Some("A folder cannot go into itself.");
		}
		if self.at == self.item.parent_id && self.item.trashed_at.is_none() {
			return Some("It is already here.");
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
		let heading = SharedString::from(format!("Move {}", self.item.name));
		let mut rows =
			div().id("drive-move-folders").role(Role::List).flex().flex_col().h(px(240.)).overflow_y_scroll();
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
					let moving = folder.id == self.item.id;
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
		div().id("drive-move").key_context(CONTEXT).track_focus(&self.focus).child(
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
				.when_some(refusal, |sheet, refusal| {
					sheet.child(div().text_size(px(12.)).text_color(p.ink_2).child(refusal))
				})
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
							kit::glass_button(&theme, "drive-move-here", "Move Here", ButtonKind::Primary)
								.when(refusal.is_some() || self.listed.is_none(), |button| button.opacity(0.5))
								.on_click(cx.listener(|picker, _, _, cx| picker.choose(cx))),
						),
				),
		)
	}
}
