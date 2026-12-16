//! "Voorbeeld", the example module's view (debug builds only, PLAN.md 7.7): its notes from the account's cache, a
//! button that adds one and one per row that renames it. Every edit goes to its sync task as a command, which
//! writes it locally and queues it; the view reads the cache again when the task says its data changed. It touches
//! no mail code: everything it uses is the [`ModuleHost`] the shell hands every module.

use gpui::{
	AnyView, App, AppContext as _, Context, FontWeight, InteractiveElement as _, IntoElement, ParentElement as _,
	Render, Role, SharedString, StatefulInteractiveElement as _, Styled as _, Subscription, Task, Window, div,
	prelude::FluentBuilder as _, px,
};
use kite_core::example::{self, Note};
use kite_core::store::Store;
use kite_glass::Depth;
use kite_glass::kit::{self, ButtonKind};

use crate::modules::{ModuleEvent, ModuleHost};
use crate::shell::theme;

pub fn open(host: &ModuleHost, window: &mut Window, cx: &mut App) -> AnyView {
	let host = host.clone();
	cx.new(|cx| ExampleView::new(host, window, cx)).into()
}

pub struct ExampleView {
	host: ModuleHost,
	notes: Vec<Note>,
	_changes: Subscription,
	load: Option<Task<()>>,
}

impl ExampleView {
	fn new(host: ModuleHost, _window: &mut Window, cx: &mut Context<Self>) -> ExampleView {
		let changes = cx.subscribe(&host.events, |view: &mut ExampleView, _, event: &ModuleEvent, cx| {
			if *event == ModuleEvent::Changed(example::NAME) {
				view.reload(cx);
			}
		});
		let mut view = ExampleView { host, notes: Vec::new(), _changes: changes, load: None };
		view.reload(cx);
		view
	}

	/// Reads the notes off the UI thread.
	fn reload(&mut self, cx: &mut Context<Self>) {
		let database = self.host.database.clone();
		self.load = Some(cx.spawn(async move |this, cx| {
			let notes = cx
				.background_executor()
				.spawn(async move {
					Store::open(&database, true)
						.ok()
						.and_then(|store| example::notes(&store.conn).ok())
						.unwrap_or_default()
				})
				.await;
			this.update(cx, |view, cx| {
				view.notes = notes;
				cx.notify();
			})
			.ok();
		}));
	}
}

impl Render for ExampleView {
	fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
		let theme = theme(window, cx);
		let p = &theme.palette;
		let count = self.notes.len();
		kit::sheet(&theme, Depth::Near)
			.id("example")
			.key_context("example")
			.role(Role::Group)
			.aria_label("Voorbeeld")
			.size_full()
			.p(px(24.))
			.flex()
			.flex_col()
			.gap(px(12.))
			.text_color(p.ink)
			.child(div().text_size(px(22.)).font_weight(FontWeight::BOLD).child("Voorbeeld"))
			.child(
				div()
					.text_size(px(13.))
					.text_color(p.ink_2)
					.child("The example module of PLAN.md 7.7, in debug builds only. Notes are saved here first."),
			)
			.child(kit::glass_button(&theme, "example-add", "Add a note", ButtonKind::Primary).on_click(cx.listener(
				move |view, _, _, _| {
					view.host.send(example::NAME, example::create_command(&format!("Note {}", count + 1)));
				},
			)))
			.child(
				div().id("example-notes").role(Role::List).aria_label("Notes").flex().flex_col().gap(px(6.)).children(
					self.notes.iter().enumerate().map(|(index, note)| {
						let (id, title) = (note.id.clone(), note.title.clone());
						div()
							.id(("example-note", index))
							.role(Role::ListItem)
							.aria_label(SharedString::from(note.title.clone()))
							.flex()
							.items_center()
							.justify_between()
							.gap(px(8.))
							.child(div().truncate().child(SharedString::from(note.title.clone())))
							.when(note.server_id.is_none(), |row| {
								row.child(div().text_size(px(12.)).text_color(p.ink_2).child("Not sent yet"))
							})
							.child(
								kit::glass_button(&theme, ("example-rename", index), "Rename", ButtonKind::Plain)
									.on_click(cx.listener(move |view, _, _, _| {
										let renamed = format!("{title} (renamed)");
										view.host.send(example::NAME, example::rename_command(&id, &renamed));
									})),
							)
					}),
				),
			)
	}
}
