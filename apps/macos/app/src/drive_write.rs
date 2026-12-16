//! Drive's writes (PLAN.md 7.3, 7.4 and 7.6, D2): new folder, rename, move (Move to…, or a row dragged onto a folder
//! or a crumb), trash, restore and delete forever, uploads from Finder or "Upload…", and the toast with Undo.
//!
//! A change shows in the frame it was asked in (`kite_core::drive::edit`: the list as the cache has it with the
//! changes laid over it) and its request goes at once, on a thread of its own, through `kite_core::drive::api`: not
//! through the outbox, since Drive has no ids a retry could reuse. The server's refusal takes the change off again,
//! with its words in the toast; an answer that never came takes it off too, and Drive checks the place again, so it
//! shows what the server has.
//!
//! Undo (⌘Z, or the toast's button) is the opposite change, sent only while the item is still as the change left it
//! (`GET` first): one changed on another device meanwhile is left alone, and the toast says so. Writes need
//! `drive:write` and a connection; without either, the actions are off and say why.

use std::path::PathBuf;
use std::time::{Duration, Instant};

use gpui::{
	AppContext as _, Context, Entity, ExternalPaths, Focusable as _, IntoElement, ParentElement as _,
	PathPromptOptions, Render, SharedString, Styled as _, Subscription, Task, Window, div, px,
};
use kite_core::drive::api::{self, Allowed, ApiError, Bulk, DriveApi};
use kite_core::drive::edit::Edit;
use kite_core::drive::upload;
use kite_core::drive::{self, Item, Kind, NAME, Place, View, sync};
use kite_core::timing::Metric;

use super::{DriveView, now_ms};
use crate::drive_move::{MoveEvent, MovePicker};
use crate::drive_share::{ShareEvent, ShareSheet};
use crate::drive_uploads;
use crate::shell::{AppState, theme};
use crate::text_field::{TextField, TextFieldEvent};

/// What a sign-in without `drive:write` is told.
pub const READ_ONLY: &str =
	"This sign-in can only look at Drive. Sign in again and allow changes to Drive to change files here.";
const SIGNED_OUT: &str = "Files change here once you are signed in.";
const OFFLINE: &str = "Changes to Drive need a connection to Kite. Uploads wait for it and start by themselves.";
/// How long a toast stays.
const TOAST_FOR: Duration = Duration::from_secs(8);
/// Changes ⌘Z can take back, newest last.
const UNDO_DEPTH: usize = 20;
/// The name a new folder starts with, selected for typing over, as in Finder.
const NEW_FOLDER: &str = "untitled folder";

/// A change to one item.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Change {
	Rename(String),
	/// Into a folder (None: the top of My Drive), named for the toast. Takes an item out of the trash too.
	Move {
		parent: Option<String>,
		into: String,
	},
	Trash,
	Restore,
	Delete,
}

impl Change {
	/// The item as the change leaves it, or None when it is gone for good; Err with what to say when it is not one.
	pub fn after(&self, item: &Item, now: i64) -> Result<Option<Item>, String> {
		let mut after = item.clone();
		match self {
			Change::Rename(name) => {
				let name = api::normalize_name(name).ok_or("Enter a name.")?;
				after.name_folded = name.to_lowercase();
				after.name = name;
			}
			Change::Move { parent, .. } => {
				if parent.as_deref() == Some(item.id.as_str()) {
					return Err(format!("{} cannot go into itself.", item.name));
				}
				after.parent_id = parent.clone();
				after.trashed_at = None;
			}
			Change::Trash => after.trashed_at = Some(now),
			Change::Restore => after.trashed_at = None,
			Change::Delete => return Ok(None),
		}
		after.updated_at = now;
		Ok(Some(after))
	}

	/// Whether the person may make it, as the web allows it.
	pub fn allowed(&self, item: &Item) -> bool {
		let allowed = Allowed::of(item);
		match self {
			Change::Rename(_) => allowed.rename,
			// Out of the trash by a move needs the owner, as a restore does.
			Change::Move { .. } => allowed.move_it || allowed.restore,
			Change::Trash => allowed.trash,
			Change::Restore => allowed.restore,
			Change::Delete => allowed.delete_forever,
		}
	}

	/// What the toast says once it is done.
	pub fn done(&self, item: &Item) -> String {
		match self {
			Change::Rename(name) => format!("Renamed {} to {name}", item.name),
			Change::Move { into, .. } => format!("Moved {} to {into}", item.name),
			Change::Trash => format!("Moved {} to Trash", item.name),
			Change::Restore => format!("Restored {}", item.name),
			Change::Delete => format!("Deleted {} for good", item.name),
		}
	}

	/// The change that takes this one back, from the item as it was before (`item`) and as it is after (`after`),
	/// when the person may make it: None for delete forever, and for a trash only its owner can take back.
	pub fn back(&self, item: &Item, after: &Item, root: &str) -> Option<Change> {
		let back = match self {
			Change::Rename(_) => Change::Rename(item.name.clone()),
			Change::Move { .. } if item.trashed_at.is_some() => Change::Trash,
			Change::Move { .. } => Change::Move { parent: item.parent_id.clone(), into: root.to_string() },
			Change::Trash => Change::Restore,
			Change::Restore => Change::Trash,
			Change::Delete => return None,
		};
		back.allowed(after).then_some(back)
	}

	/// The request, sent on a thread of its own. A move, a trash and a restore go through the bulk route (one item),
	/// which also takes an item out of the trash when it moves it.
	fn send(&self, api: &DriveApi, id: &str) -> Result<Option<Item>, ApiError> {
		let ids = [id.to_string()];
		match self {
			Change::Rename(name) => api.update(id, Some(name), None).map(Some),
			Change::Move { parent, .. } => api.bulk(&ids, Bulk::Move, parent.as_deref()).map(|_| None),
			Change::Trash => api.bulk(&ids, Bulk::Trash, None).map(|_| None),
			Change::Restore => api.bulk(&ids, Bulk::Restore, None).map(|_| None),
			Change::Delete => api.bulk(&ids, Bulk::Delete, None).map(|_| None),
		}
	}
}

/// Whether the server's item is as a change left it: an undo is sent only then.
pub fn unchanged_since(now: &Item, expected: &Item) -> bool {
	now.name == expected.name
		&& now.parent_id == expected.parent_id
		&& now.trashed_at.is_some() == expected.trashed_at.is_some()
}

/// Why a write did not go through.
#[derive(Debug)]
pub enum WriteError {
	Api(ApiError),
	/// The item is no longer as the change being undone left it (changed on another device): it is left alone.
	ChangedElsewhere(Box<Item>),
}

impl From<ApiError> for WriteError {
	fn from(error: ApiError) -> WriteError {
		WriteError::Api(error)
	}
}

/// What the toast says about a write that did not go through, for the item named `name`.
pub fn refusal_text(error: &WriteError, name: &str) -> String {
	match error {
		WriteError::ChangedElsewhere(now) => {
			format!("{} was changed elsewhere since, so it was left as it is.", now.name)
		}
		WriteError::Api(ApiError::ReadOnly) => READ_ONLY.into(),
		WriteError::Api(ApiError::Gone(_)) => format!("{name} is no longer in Drive."),
		WriteError::Api(ApiError::SignedOut(_)) => "Sign in again to change Drive.".into(),
		WriteError::Api(error) if error.offline() => {
			format!("Kite could not be reached, so {name} was not changed. Try again once you are online.")
		}
		WriteError::Api(ApiError::MaybeSent(_)) => {
			format!("Kite did not answer, so {name} may not have changed. Drive shows it as Kite has it in a moment.")
		}
		WriteError::Api(error) => error.text(),
	}
}

/// What was just done, with Undo when it can be taken back.
pub struct Toast {
	pub text: SharedString,
	/// The [`Undo`] its button takes back.
	pub undo: Option<u64>,
	_hide: Task<()>,
}

/// A change ⌘Z can take back.
pub struct Undo {
	serial: u64,
	what: String,
	/// The item as the change left it: the undo goes only while the server still has it so.
	after: Item,
	back: Change,
}

/// A name being typed: an item's new name, or a new folder's.
pub struct Renaming {
	/// The item's id, or the new folder's stand-in id.
	pub id: String,
	/// A new folder (its row is a stand-in until the server made it).
	pub new: bool,
	pub field: Entity<TextField>,
	_subscription: Subscription,
}

/// A sheet over Drive.
pub enum Dialog {
	Move {
		picker: Entity<MovePicker>,
		_subscription: Subscription,
	},
	Share {
		sheet: Entity<ShareSheet>,
		_subscription: Subscription,
	},
	/// "Delete Immediately…" asks first.
	Delete(Item),
}

/// A row being dragged onto a folder.
#[derive(Clone)]
pub struct Dragged {
	pub item: Item,
}

/// What follows the pointer while a row is dragged.
pub struct DragPreview {
	name: SharedString,
}

impl Render for DragPreview {
	fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
		let theme = theme(window, cx);
		let p = &theme.palette;
		div()
			.px(px(10.))
			.py(px(4.))
			.rounded(px(theme.metrics.r_ctl))
			.bg(p.glass_toast)
			.text_color(p.on_dark)
			.text_size(px(13.))
			.child(self.name.clone())
	}
}

impl DragPreview {
	pub fn of(dragged: &Dragged, cx: &mut gpui::App) -> Entity<DragPreview> {
		let name = SharedString::from(dragged.item.name.clone());
		cx.new(|_| DragPreview { name })
	}
}

/// Runs `work` with the account's Drive client on a thread of its own and hands its answer to `done` on the UI
/// thread (blocking requests stay off the executor's threads, as downloads do).
pub fn request<T: Send + 'static>(
	api: DriveApi,
	work: impl FnOnce(&DriveApi) -> T + Send + 'static,
	cx: &mut gpui::App,
) -> Task<Option<T>> {
	let (sender, receiver) = futures::channel::oneshot::channel();
	std::thread::Builder::new()
		.name("kite-drive-write".into())
		.spawn(move || {
			let _ = sender.send(work(&api));
		})
		.ok();
	cx.background_executor().spawn(async move { receiver.await.ok() })
}

impl DriveView {
	/// The account's Drive client for writes, or None without credentials.
	pub(super) fn api(&self, cx: &gpui::App) -> Option<DriveApi> {
		Some(DriveApi {
			origin: self.host.record.server.clone(),
			credentials: self.host.credentials.clone()?,
			transport: cx.global::<AppState>().transport.clone(),
		})
	}

	/// Why nothing can be changed now (read-only, signed out, offline), or None.
	pub(super) fn write_refusal(&self, cx: &gpui::App) -> Option<&'static str> {
		self.upload_refusal().or_else(|| drive_uploads::offline(cx).map(|_| OFFLINE))
	}

	/// Why nothing can be uploaded (uploads wait for the network, so being offline is no reason).
	pub(super) fn upload_refusal(&self) -> Option<&'static str> {
		let Some(credentials) = &self.host.credentials else { return Some(SIGNED_OUT) };
		if self.read_only || !DriveApi::may_write(credentials.as_ref()) {
			return Some(READ_ONLY);
		}
		None
	}

	/// Says why when nothing can be changed now; true then.
	fn refused(&mut self, cx: &mut Context<Self>) -> bool {
		match self.write_refusal(cx) {
			Some(why) => {
				self.say(why, None, cx);
				true
			}
			None => false,
		}
	}

	/// Where new items go from here: the folder on screen (None: the top of My Drive), when the place takes them.
	pub(super) fn new_items_go(&self, cx: &gpui::App) -> Option<Option<String>> {
		if self.search_text(cx).is_some() {
			return None;
		}
		let listed = self.listed.as_ref().filter(|listed| listed.place == self.place)?;
		let role = if self.place == Place::View(View::Mine) { "owner" } else { listed.role.as_str() };
		if !api::takes_new_items(&self.place, role) {
			return None;
		}
		Some(match &self.place {
			Place::Folder(id) => Some(id.clone()),
			_ => None,
		})
	}

	/// The name of the folder on screen (the view's for a view), for toasts.
	fn place_name(&self) -> String {
		match &self.place {
			Place::Folder(id) => self
				.listed
				.as_ref()
				.and_then(|listed| listed.path.iter().find(|crumb| crumb.id == *id))
				.map_or_else(|| "the folder".to_string(), |crumb| crumb.name.clone()),
			Place::View(view) => view.title().to_string(),
			Place::Search => "Drive".into(),
		}
	}

	// MARK: Changes

	/// Shows a change in this frame and sends it. `undoing` is the undo it carries out: it goes only while the item
	/// is still as that change left it.
	pub(super) fn change(
		&mut self,
		item: Item,
		change: Change,
		how: &str,
		undoing: Option<Undo>,
		cx: &mut Context<Self>,
	) {
		let started = Instant::now();
		self.end_rename(cx);
		if self.refused(cx) {
			return;
		}
		if !change.allowed(&item) {
			self.say(&format!("{} cannot be changed that way here.", item.name), None, cx);
			return;
		}
		let now = now_ms();
		let after = match change.after(&item, now) {
			Ok(after) => after,
			Err(why) => {
				self.say(&why, None, cx);
				return;
			}
		};
		if after.as_ref().is_some_and(|after| {
			after.name == item.name && after.parent_id == item.parent_id && after.trashed_at == item.trashed_at
		}) {
			return;
		}
		let Some(api) = self.api(cx) else { return };
		self.writes += 1;
		let serial = self.writes;
		self.edits.push(Edit { serial, id: item.id.clone(), after: after.clone(), confirmed_at: None });
		self.relist(cx);
		let detail = self.detail(&format!("how={how};change={}", change_key(&change)), cx);
		self.frame_metrics.push((Metric::DriveAction, started, detail));
		let expected = undoing.as_ref().map(|undo| undo.after.clone());
		let (id, sent) = (item.id.clone(), change.clone());
		let answer = request(
			api,
			move |api| -> Result<Option<Item>, WriteError> {
				if let Some(expected) = expected {
					let now = api.item(&id)?;
					if !unchanged_since(&now, &expected) {
						return Err(WriteError::ChangedElsewhere(Box::new(now)));
					}
				}
				Ok(sent.send(api, &id)?)
			},
			cx,
		);
		let undoing = undoing.map(|undo| undo.what);
		cx.spawn(async move |this, cx| {
			let result = answer.await.unwrap_or(Err(WriteError::Api(ApiError::Server(0))));
			this.update(cx, |view, cx| view.written(serial, item, change, after, result, undoing, cx)).ok();
		})
		.detach();
		self.publish_state(cx);
		cx.notify();
	}

	#[allow(clippy::too_many_arguments, reason = "one write's whole story, from its one caller")]
	fn written(
		&mut self,
		serial: u64,
		item: Item,
		change: Change,
		after: Option<Item>,
		result: Result<Option<Item>, WriteError>,
		undoing: Option<String>,
		cx: &mut Context<Self>,
	) {
		match result {
			Ok(server) => {
				let now = now_ms();
				for edit in self.edits.iter_mut().filter(|edit| edit.serial == serial) {
					edit.confirmed_at = Some(now);
					if let (Some(server), Some(_)) = (&server, &edit.after) {
						edit.after = Some(server.clone());
					}
				}
				self.relist(cx);
				self.host.send(NAME, sync::refresh());
				let after = server.or(after);
				let what = change.done(&item);
				match (undoing, after.as_ref().and_then(|after| change.back(&item, after, &self.root_name()))) {
					(Some(undone), _) => self.say(&format!("Undone: {undone}"), None, cx),
					(None, Some(back)) => {
						let after = after.expect("a change with a way back leaves the item");
						self.remember(serial, what.clone(), after, back);
						self.say(&what, Some(serial), cx);
					}
					(None, None) => self.say(&what, None, cx),
				}
			}
			Err(error) => {
				self.edits.retain(|edit| edit.serial != serial);
				self.relist(cx);
				if matches!(error, WriteError::Api(ApiError::ReadOnly)) {
					self.read_only = true;
				}
				if !matches!(error, WriteError::Api(ref api) if api.offline()) {
					self.host.send(NAME, sync::refresh());
				}
				eprintln!("kite-drive: {} {}: {error:?}", change_key(&change), item.id);
				self.say(&refusal_text(&error, &item.name), None, cx);
			}
		}
		self.publish_state(cx);
		cx.notify();
	}

	/// The name of the top the current place belongs to, for a move back there.
	fn root_name(&self) -> String {
		match &self.place {
			Place::Folder(_) => self.place_name(),
			_ => View::Mine.title().to_string(),
		}
	}

	fn remember(&mut self, serial: u64, what: String, after: Item, back: Change) {
		self.undo.push(Undo { serial, what, after, back });
		if self.undo.len() > UNDO_DEPTH {
			self.undo.remove(0);
		}
	}

	/// The list on screen again from the cache's, with the changes laid over it; changes the cache now shows (or
	/// that waited long enough) are let go of.
	pub(super) fn relist(&mut self, cx: &gpui::App) {
		let now = now_ms();
		let order = self.order;
		let searching = self.search_text(cx).is_some();
		let Some(listed) = self.listed.as_mut() else { return };
		let place = if searching || listed.search.is_some() { Place::Search } else { listed.place.clone() };
		let (base, fetched) = (listed.base.clone(), listed.fetched_at);
		self.edits.retain(|edit| !drive::edit::settled(edit, &base, &place, fetched, now));
		match drive::edit::relist(&base, &listed.base_ranks, &place, &self.edits, order) {
			Some((items, ranks, rows)) => {
				listed.items = std::sync::Arc::new(items);
				listed.ranks = std::sync::Arc::new(ranks);
				listed.rows = rows;
			}
			None if !std::sync::Arc::ptr_eq(&listed.items, &base) => {
				listed.items = base;
				listed.ranks = listed.base_ranks.clone();
				listed.rows = drive::sort::sorted(&listed.items, &listed.ranks, order);
			}
			None => {}
		}
		listed.order = order;
		self.find_chosen();
	}

	// MARK: The toast and Undo

	/// Shows a toast, replacing the one before.
	pub(super) fn say(&mut self, text: &str, undo: Option<u64>, cx: &mut Context<Self>) {
		let hide = cx.spawn(async move |this, cx| {
			cx.background_executor().timer(TOAST_FOR).await;
			this.update(cx, |view, cx| {
				view.toast = None;
				cx.notify();
			})
			.ok();
		});
		self.toast = Some(Toast { text: SharedString::from(text.to_string()), undo, _hide: hide });
		cx.notify();
	}

	/// The toast's Undo.
	pub(super) fn undo_toast(&mut self, serial: u64, cx: &mut Context<Self>) {
		self.toast = None;
		if let Some(index) = self.undo.iter().position(|undo| undo.serial == serial) {
			let undo = self.undo.remove(index);
			self.take_back(undo, cx);
		}
		self.publish_state(cx);
	}

	/// ⌘Z: takes the last change back.
	pub fn undo(&mut self, _: &mut Window, cx: &mut Context<Self>) {
		let Some(undo) = self.undo.pop() else { return };
		self.take_back(undo, cx);
		self.publish_state(cx);
	}

	fn take_back(&mut self, undo: Undo, cx: &mut Context<Self>) {
		let (item, back) = (undo.after.clone(), undo.back.clone());
		self.change(item, back, "undo", Some(undo), cx);
	}

	// MARK: Rename and new folder

	/// `↩`: the chosen item's name becomes a field, its name without the extension selected.
	pub fn rename(&mut self, window: &mut Window, cx: &mut Context<Self>) {
		let Some(item) = self.chosen_item(cx) else { return };
		if self.refused(cx) {
			return;
		}
		if !Allowed::of(&item).rename {
			self.say(&format!("{} cannot be renamed here.", item.name), None, cx);
			return;
		}
		let name = item.name.clone();
		let stem = match name.rfind('.') {
			Some(dot) if dot > 0 && !item.is_folder() => dot,
			_ => name.len(),
		};
		self.start_rename(item.id, false, &name, 0..stem, window, cx);
	}

	/// `⇧⌘N`: a folder named "untitled folder" in the place on screen, its name a field; it is made on `↩`.
	pub fn new_folder(&mut self, window: &mut Window, cx: &mut Context<Self>) {
		if self.refused(cx) {
			return;
		}
		let Some(parent) = self.new_items_go(cx) else {
			self.say("Open My Drive or a folder you can edit to make a folder there.", None, cx);
			return;
		};
		let now = now_ms();
		self.writes += 1;
		let serial = self.writes;
		let id = format!("new:{serial}");
		let role = self.listed.as_ref().map_or("owner", |listed| listed.role.as_str());
		let stand_in = Item {
			id: id.clone(),
			kind: Kind::Folder,
			name: NEW_FOLDER.into(),
			name_folded: NEW_FOLDER.into(),
			size: 0,
			content_type: String::new(),
			parent_id: parent,
			owner_id: String::new(),
			owner_name: String::new(),
			role: if role.is_empty() || self.place == Place::View(View::Mine) { "owner".into() } else { role.into() },
			shared: false,
			trashed_at: None,
			updated_at: now,
		};
		self.edits.push(Edit { serial, id: id.clone(), after: Some(stand_in), confirmed_at: None });
		self.relist(cx);
		self.chosen = Some(id.clone());
		self.find_chosen();
		if let Some(row) = self.chosen_row {
			self.scroll.scroll_to_item(row, gpui::ScrollStrategy::Nearest);
		}
		self.start_rename(id, true, NEW_FOLDER, 0..NEW_FOLDER.len(), window, cx);
	}

	fn start_rename(
		&mut self,
		id: String,
		new: bool,
		name: &str,
		selected: std::ops::Range<usize>,
		window: &mut Window,
		cx: &mut Context<Self>,
	) {
		self.end_rename(cx);
		let field = cx.new(|cx| {
			let mut field = TextField::new("Name", "Name", cx);
			field.set_text(name, cx);
			field.select(selected, cx);
			field
		});
		let subscription = cx.subscribe_in(
			&field,
			window,
			|view: &mut DriveView, _, event: &TextFieldEvent, window, cx| match event {
				TextFieldEvent::Submit => view.commit_rename(window, cx),
				TextFieldEvent::Cancel => {
					view.end_rename(cx);
					window.focus(&view.focus, cx);
				}
				_ => {}
			},
		);
		let focus = field.read(cx).focus_handle(cx);
		window.focus(&focus, cx);
		self.renaming = Some(Renaming { id, new, field, _subscription: subscription });
		self.publish_state(cx);
		cx.notify();
	}

	/// Stops typing a name without changing it: a new folder's stand-in goes.
	pub(super) fn end_rename(&mut self, cx: &mut Context<Self>) {
		let Some(renaming) = self.renaming.take() else { return };
		if renaming.new {
			self.edits.retain(|edit| edit.id != renaming.id);
			self.relist(cx);
		}
		self.publish_state(cx);
		cx.notify();
	}

	/// `↩` in the name field (or a click elsewhere): renames the item, or makes the new folder.
	pub(super) fn commit_rename(&mut self, window: &mut Window, cx: &mut Context<Self>) {
		let Some(renaming) = self.renaming.as_ref() else { return };
		let (id, new) = (renaming.id.clone(), renaming.new);
		let name = renaming.field.read(cx).text().to_string();
		window.focus(&self.focus, cx);
		if new {
			self.make_folder(id, name, cx);
			return;
		}
		self.end_rename(cx);
		let Some(item) =
			self.listed.as_ref().and_then(|listed| listed.items.iter().find(|item| item.id == id).cloned())
		else {
			return;
		};
		self.change(item, Change::Rename(name), "rename", None, cx);
	}

	/// The new folder's name was typed: the stand-in takes it, and the folder is made.
	fn make_folder(&mut self, id: String, name: String, cx: &mut Context<Self>) {
		let started = Instant::now();
		let Some(name) = api::normalize_name(&name) else {
			self.say("Enter a folder name.", None, cx);
			return;
		};
		self.renaming = None;
		let Some(edit) = self.edits.iter_mut().find(|edit| edit.id == id) else { return };
		let serial = edit.serial;
		let Some(stand_in) = edit.after.as_mut() else { return };
		stand_in.name_folded = name.to_lowercase();
		stand_in.name = name.clone();
		let parent = stand_in.parent_id.clone();
		self.relist(cx);
		let detail = self.detail("how=new_folder;change=new_folder", cx);
		self.frame_metrics.push((Metric::DriveAction, started, detail));
		let Some(api) = self.api(cx) else { return };
		let asked = now_ms();
		let answer = request(api, move |api| api.create_folder(&name, parent.as_deref(), asked), cx);
		cx.spawn(async move |this, cx| {
			let result = answer.await.unwrap_or(Err(ApiError::Server(0)));
			this.update(cx, |view, cx| view.folder_made(serial, id, result, cx)).ok();
		})
		.detach();
		self.publish_state(cx);
		cx.notify();
	}

	fn folder_made(&mut self, serial: u64, stand_in: String, result: Result<Item, ApiError>, cx: &mut Context<Self>) {
		let name = self
			.edits
			.iter()
			.find(|edit| edit.serial == serial)
			.and_then(|edit| edit.after.as_ref().map(|after| after.name.clone()))
			.unwrap_or_else(|| NEW_FOLDER.into());
		self.edits.retain(|edit| edit.serial != serial);
		match result {
			Ok(folder) => {
				self.edits.push(Edit {
					serial,
					id: folder.id.clone(),
					after: Some(folder.clone()),
					confirmed_at: Some(now_ms()),
				});
				if self.chosen.as_deref() == Some(stand_in.as_str()) {
					self.chosen = Some(folder.id.clone());
				}
				self.relist(cx);
				self.host.send(NAME, sync::refresh());
				let what = format!("Made the folder {}", folder.name);
				// Undo puts a folder just made in the trash, as Finder does.
				self.remember(serial, what.clone(), folder, Change::Trash);
				self.say(&what, Some(serial), cx);
			}
			Err(error) => {
				self.relist(cx);
				if matches!(error, ApiError::ReadOnly) {
					self.read_only = true;
				}
				self.say(&refusal_text(&WriteError::Api(error), &name), None, cx);
			}
		}
		self.publish_state(cx);
		cx.notify();
	}

	// MARK: Trash, restore, delete

	/// `⌘⌫`: the chosen item to the trash.
	pub fn move_to_trash(&mut self, _: &mut Window, cx: &mut Context<Self>) {
		let Some(item) = self.chosen_item(cx) else { return };
		self.change(item, Change::Trash, "key", None, cx);
	}

	pub fn restore(&mut self, _: &mut Window, cx: &mut Context<Self>) {
		let Some(item) = self.chosen_item(cx) else { return };
		self.change(item, Change::Restore, "key", None, cx);
	}

	/// `⌥⌘⌫`: asks first; there is no undo.
	pub fn delete_forever(&mut self, _: &mut Window, cx: &mut Context<Self>) {
		let Some(item) = self.chosen_item(cx) else { return };
		if self.refused(cx) {
			return;
		}
		if !Allowed::of(&item).delete_forever {
			self.say("Only items in the Trash that are yours can be deleted for good.", None, cx);
			return;
		}
		self.dialog = Some(Dialog::Delete(item));
		self.publish_state(cx);
		cx.notify();
	}

	pub(super) fn answer_delete(&mut self, delete: bool, window: &mut Window, cx: &mut Context<Self>) {
		let Some(Dialog::Delete(item)) = self.dialog.take() else { return };
		window.focus(&self.focus, cx);
		if delete {
			self.change(item, Change::Delete, "key", None, cx);
		}
		self.publish_state(cx);
		cx.notify();
	}

	// MARK: Move

	/// "Move to…": a folder picker; the item goes where it is chosen.
	pub fn move_to(&mut self, window: &mut Window, cx: &mut Context<Self>) {
		let Some(item) = self.chosen_item(cx) else { return };
		if self.refused(cx) {
			return;
		}
		let Some(api) = self.api(cx) else { return };
		if !(Change::Move { parent: None, into: String::new() }).allowed(&item) {
			self.say(&format!("{} cannot be moved here.", item.name), None, cx);
			return;
		}
		let picker = cx.new(|cx| MovePicker::new(api, item.clone(), window, cx));
		let subscription =
			cx.subscribe_in(&picker, window, move |view: &mut DriveView, _, event: &MoveEvent, window, cx| {
				let MoveEvent::Chosen { parent, name } = event.clone() else {
					view.close_dialog(window, cx);
					return;
				};
				view.close_dialog(window, cx);
				view.change(item.clone(), Change::Move { parent, into: name }, "move_to", None, cx);
			});
		self.dialog = Some(Dialog::Move { picker, _subscription: subscription });
		self.publish_state(cx);
		cx.notify();
	}

	/// A row dropped onto a folder row or a crumb (`parent` None: the top of My Drive).
	pub(super) fn drop_on(&mut self, dragged: &Dragged, parent: Option<String>, into: String, cx: &mut Context<Self>) {
		let item = dragged.item.clone();
		if parent.as_deref() == Some(item.id.as_str()) || (parent == item.parent_id && item.trashed_at.is_none()) {
			return;
		}
		self.change(item, Change::Move { parent, into }, "drag", None, cx);
	}

	// MARK: Share

	/// "Share…": people and public links, as the web allows them.
	pub fn share(&mut self, window: &mut Window, cx: &mut Context<Self>) {
		let Some(item) = self.chosen_item(cx) else { return };
		self.open_share(item, false, window, cx);
	}

	/// "Copy Link": the item's live public link on the clipboard; with none that can be said again, the share sheet
	/// asks for Create Link and copies the link it makes (a public link is never made without being asked).
	pub fn copy_link(&mut self, window: &mut Window, cx: &mut Context<Self>) {
		let Some(item) = self.chosen_item(cx) else { return };
		self.open_share(item, true, window, cx);
	}

	fn open_share(&mut self, item: Item, copy: bool, window: &mut Window, cx: &mut Context<Self>) {
		if self.refused(cx) {
			return;
		}
		let allowed = Allowed::of(&item);
		if !allowed.share || (copy && !allowed.links) {
			let what = if copy { "Only its owner can make a link to" } else { "You cannot share" };
			self.say(&format!("{what} {}.", item.name), None, cx);
			return;
		}
		let Some(api) = self.api(cx) else { return };
		let sheet = cx.new(|cx| ShareSheet::new(api, item, copy, window, cx));
		let subscription =
			cx.subscribe_in(&sheet, window, |view: &mut DriveView, _, event: &ShareEvent, window, cx| match event {
				ShareEvent::Close => view.close_dialog(window, cx),
				ShareEvent::Changed => view.host.send(NAME, sync::refresh()),
				ShareEvent::Copied(text) => {
					let text = text.clone();
					view.close_dialog(window, cx);
					view.say(&text, None, cx);
				}
			});
		self.dialog = Some(Dialog::Share { sheet, _subscription: subscription });
		self.publish_state(cx);
		cx.notify();
	}

	pub(super) fn close_dialog(&mut self, window: &mut Window, cx: &mut Context<Self>) {
		self.dialog = None;
		window.focus(&self.focus, cx);
		self.publish_state(cx);
		cx.notify();
	}

	// MARK: Uploads

	/// `⇧⌘U`: files and folders chosen in the open panel go into the place on screen.
	pub fn upload(&mut self, _: &mut Window, cx: &mut Context<Self>) {
		if let Some(why) = self.upload_refusal() {
			self.say(why, None, cx);
			return;
		}
		let Some(parent) = self.new_items_go(cx) else {
			self.say("Open My Drive or a folder you can edit to upload into it.", None, cx);
			return;
		};
		let chosen = cx.prompt_for_paths(PathPromptOptions {
			files: true,
			directories: true,
			multiple: true,
			prompt: Some("Upload".into()),
		});
		let into = self.place_name();
		cx.spawn(async move |this, cx| {
			let Ok(Ok(Some(paths))) = chosen.await else { return };
			this.update(cx, |view, cx| view.upload_paths(paths, parent, into, cx)).ok();
		})
		.detach();
	}

	/// Files from Finder dropped on the list (`parent`: the place, or the folder row they were dropped on).
	pub(super) fn drop_paths(
		&mut self,
		paths: &ExternalPaths,
		parent: Option<Option<String>>,
		into: Option<String>,
		cx: &mut Context<Self>,
	) {
		if let Some(why) = self.upload_refusal() {
			self.say(why, None, cx);
			return;
		}
		let Some(parent) = parent.or_else(|| self.new_items_go(cx)) else {
			self.say("Drop files on My Drive or on a folder you can edit.", None, cx);
			return;
		};
		let into = into.unwrap_or_else(|| self.place_name());
		self.upload_paths(paths.paths().to_vec(), parent, into, cx);
	}

	/// Plans the upload off the UI thread (a folder is walked) and hands it to the account's uploads.
	pub(super) fn upload_paths(
		&mut self,
		paths: Vec<PathBuf>,
		parent: Option<String>,
		into: String,
		cx: &mut Context<Self>,
	) {
		if paths.is_empty() {
			return;
		}
		let batch = format!("{}-{}", now_ms(), self.writes);
		self.writes += 1;
		let planned = cx.background_executor().spawn(async move {
			upload::plan(&paths, parent.as_deref(), &batch, now_ms()).map_err(|error| format!("{error}."))
		});
		cx.spawn(async move |this, cx| {
			let rows = match planned.await {
				Ok(rows) => rows,
				Err(why) => {
					this.update(cx, |view, cx| view.say(&why, None, cx)).ok();
					return;
				}
			};
			let files = rows.iter().filter(|row| row.kind == upload::TransferKind::File).count();
			let added = cx.update(|cx| drive_uploads::add(rows, cx)).await;
			this.update(cx, |view, cx| {
				match added {
					Ok(_) => {
						let what = match files {
							1 => "1 file".to_string(),
							count => format!("{count} files"),
						};
						view.say(&format!("Uploading {what} to {into}"), None, cx);
						view.transfers_seen = false;
					}
					Err(why) => view.say(&why, None, cx),
				}
				cx.notify();
			})
			.ok();
		})
		.detach();
	}

	pub fn toggle_transfers(&mut self, _: &mut Window, cx: &mut Context<Self>) {
		self.transfers_open = !self.transfers_open;
		self.transfers_seen = true;
		self.publish_state(cx);
		cx.notify();
	}
}

/// The kind of change, for logs and measurements.
fn change_key(change: &Change) -> &'static str {
	match change {
		Change::Rename(_) => "rename",
		Change::Move { .. } => "move",
		Change::Trash => "trash",
		Change::Restore => "restore",
		Change::Delete => "delete",
	}
}

#[cfg(test)]
mod tests {
	use super::*;
	use kite_core::http::HttpError;

	fn item(id: &str, role: &str) -> Item {
		Item {
			id: id.into(),
			kind: Kind::File,
			name: "Plan.pdf".into(),
			name_folded: "plan.pdf".into(),
			size: 1,
			content_type: String::new(),
			parent_id: Some("d1".into()),
			owner_id: "u1".into(),
			owner_name: "Ada".into(),
			role: role.into(),
			shared: false,
			trashed_at: None,
			updated_at: 1,
		}
	}

	#[test]
	fn changes_show_as_they_will_be_and_go_back_the_way_they_came() {
		let mine = item("f1", "owner");
		let renamed = Change::Rename("  Plan\u{0}v2.pdf ".into()).after(&mine, 5).unwrap().unwrap();
		assert_eq!((renamed.name.as_str(), renamed.name_folded.as_str()), ("Plan v2.pdf", "plan v2.pdf"));
		assert_eq!(Change::Rename("..".into()).after(&mine, 5), Err("Enter a name.".into()));
		let moved = Change::Move { parent: None, into: "My Drive".into() }.after(&mine, 5).unwrap().unwrap();
		assert_eq!(moved.parent_id, None);
		assert!(Change::Move { parent: Some("f1".into()), into: String::new() }.after(&mine, 5).is_err());
		let trashed = Change::Trash.after(&mine, 5).unwrap().unwrap();
		assert_eq!(trashed.trashed_at, Some(5));
		assert_eq!(Change::Delete.after(&trashed, 5), Ok(None));

		// The way back, and only where the person may take it.
		assert_eq!(Change::Trash.back(&mine, &trashed, "My Drive"), Some(Change::Restore));
		assert_eq!(Change::Rename("x".into()).back(&mine, &renamed, ""), Some(Change::Rename("Plan.pdf".into())));
		assert_eq!(
			Change::Move { parent: None, into: String::new() }.back(&mine, &moved, "Plans"),
			Some(Change::Move { parent: Some("d1".into()), into: "Plans".into() })
		);
		assert_eq!(Change::Delete.back(&trashed, &trashed, ""), None);
		let theirs = item("f2", "edit");
		let mut trashed_theirs = theirs.clone();
		trashed_theirs.trashed_at = Some(5);
		assert!(Change::Trash.allowed(&theirs));
		assert_eq!(Change::Trash.back(&theirs, &trashed_theirs, ""), None, "only the owner restores");
		assert!(!Change::Rename("x".into()).allowed(&item("f3", "view")));
		assert!(!Change::Delete.allowed(&mine), "only from the trash");
		assert!(Change::Move { parent: None, into: String::new() }.allowed(&trashed), "out of the trash by a move");
	}

	#[test]
	fn an_undo_goes_only_while_nothing_else_changed_the_item() {
		let after = item("f1", "owner");
		let mut renamed_elsewhere = after.clone();
		renamed_elsewhere.name = "Other.pdf".into();
		let mut touched = after.clone();
		touched.updated_at = 99;
		assert!(unchanged_since(&touched, &after), "a newer time alone is no change");
		assert!(!unchanged_since(&renamed_elsewhere, &after));
		let text = refusal_text(&WriteError::ChangedElsewhere(Box::new(renamed_elsewhere)), "Plan.pdf");
		assert!(text.starts_with("Other.pdf was changed elsewhere"), "{text}");
	}

	#[test]
	fn refusals_say_what_happened() {
		let name = "Plan.pdf";
		let say = |error: ApiError| refusal_text(&WriteError::Api(error), name);
		assert_eq!(say(ApiError::ReadOnly), READ_ONLY);
		assert_eq!(say(ApiError::Gone("x".into())), "Plan.pdf is no longer in Drive.");
		assert!(say(ApiError::NotSent(HttpError::Network("offline".into()))).contains("could not be reached"));
		assert!(say(ApiError::MaybeSent(HttpError::Timeout("slow".into()))).contains("may not have changed"));
		let quota = say(ApiError::Refused { status: 413, message: "Over quota".into(), code: None });
		assert!(!quota.is_empty());
		let conflict =
			say(ApiError::Refused { status: 409, message: "A folder cannot go into itself".into(), code: None });
		assert!(conflict.starts_with("A folder cannot go into itself"), "{conflict}");
	}
}
