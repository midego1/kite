//! Drive's view (PLAN.md 7.4, D1: reading). The middle sheet lists a place (My Drive, Recent, Shared with me, Trash
//! or a folder) with the columns Name, Owner, Modified and Size, sorted here since the server sorts by date alone;
//! a breadcrumb and the views sit in its toolbar. The right sheet shows the chosen item.
//!
//! Everything comes from the account's cache (`kite_core::drive::store`), read off the UI thread together with the
//! sort ranks of the list (`sort::Ranks`), so a click on a column sorts on the UI thread within a frame. The sync
//! task revalidates the place on screen (it is told which, and when Drive is on screen) and answers with
//! [`ModuleEvent::Changed`], after which the place is read again.
//!
//! A file's content is downloaded when it is opened (Quick Look with Space, ⌘O or ⌘↓ in its own app, "Download
//! To…", "Show in Finder") into the account's Drive cache (`paths::drive_cache`), with Range so a download resumes;
//! the sync task records it and keeps the cache within its limit. Downloads are quarantined, and a file that can run
//! code or hide other files (`drive::risk`, the web's rules) is shown in Finder instead of opened, so Gatekeeper and
//! the person decide.
//!
//! Writing (D2) is in `drive_write.rs`: new folder, rename, move, trash, restore and delete forever show in the frame
//! they are asked in and go to the server at once, uploads go to the account's uploader (`drive_uploads.rs`), and
//! sharing is a sheet of its own (`drive_share.rs`). A toast says what was done, with Undo (⌘Z too).
//!
//! Its commands are in the registry (`commands.rs`) under the key context [`CONTEXT`]; they reach the view through
//! [`with_drive`] and read [`state`] for their enabled checks.

use std::collections::HashSet;
use std::ops::Range;
use std::path::{Path, PathBuf};
use std::rc::Rc;
use std::sync::Arc;
use std::sync::atomic::Ordering;
use std::time::{Duration, Instant};

use gpui::{
	AnyElement, AnyView, App, AppContext as _, ClickEvent, Context, Entity, ExternalPaths, FocusHandle, Focusable,
	FontWeight, Global, InteractiveElement as _, IntoElement, ParentElement as _, Render, Role, ScrollStrategy,
	SharedString, StatefulInteractiveElement as _, Styled as _, Subscription, Task, UniformListScrollHandle,
	WeakEntity, Window, canvas, div, prelude::FluentBuilder as _, px, uniform_list,
};
use kite_core::calendar::{Zone, layout};
use kite_core::drive::api::Allowed;
use kite_core::drive::download::{self, DownloadError, Downloaded, Downloader, Progress};
use kite_core::drive::edit::Edit;
use kite_core::drive::sort::{self, Column, Order, Ranks};
use kite_core::drive::store::{self, Listing};
use kite_core::drive::upload::{Shown, Status, TransferKind, Uploader};
use kite_core::drive::{self, Crumb, Item, NAME, Place, Usage, View, sync};
use kite_core::store::Store;
use kite_core::timing::{Metric, TimingLog};
use kite_glass::kit::{self, ButtonKind};
use kite_glass::{Depth, Theme};

use self::write::{Dialog, DragPreview, Dragged};
use crate::drive_uploads::{self, DriveUploads};
use crate::modules::{ModuleEvent, ModuleHost};
use crate::shell::{AppState, theme};
use crate::text_field::{TextField, TextFieldEvent};

#[path = "drive_write.rs"]
pub(crate) mod write;

/// The key context of Drive: its commands' keys apply only inside it.
pub const CONTEXT: &str = "Drive";
const ROW_HEIGHT: f32 = 30.;
const OWNER_WIDTH: f32 = 150.;
const MODIFIED_WIDTH: f32 = 150.;
const SIZE_WIDTH: f32 = 84.;
/// Typing waits this long before the server is asked too.
const SEARCH_PAUSE: Duration = Duration::from_millis(300);
/// How often a download's progress is redrawn.
const PROGRESS_TICK: Duration = Duration::from_millis(250);
/// Uploads the list shows (the newest).
const TRANSFERS_SHOWN: usize = 200;
/// How long Quick Look is watched for its panel.
const QUICK_LOOK_WAIT: Duration = Duration::from_secs(2);

pub fn open(host: &ModuleHost, window: &mut Window, cx: &mut App) -> AnyView {
	let host = host.clone();
	let view = cx.new(|cx| DriveView::new(host, window, cx));
	cx.set_global(ActiveDrive { view: Some(view.downgrade()), state: DriveState::default() });
	view.into()
}

/// The window's Drive, for commands run from a key, the menu or the palette, and what it shows for their enabled
/// checks (read here, so a check never reads the view while it is being updated).
#[derive(Default)]
pub struct ActiveDrive {
	view: Option<WeakEntity<DriveView>>,
	state: DriveState,
}

impl Global for ActiveDrive {}

/// What Drive shows.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct DriveState {
	/// The place asked for is read from the cache and listed.
	pub ready: bool,
	/// Rows listed.
	pub rows: usize,
	/// A folder is listed (not a view).
	pub in_folder: bool,
	/// Something is typed into its search.
	pub searching: bool,
	/// An item is chosen.
	pub chosen: bool,
	/// The chosen item is a file.
	pub file: bool,
	/// The chosen file is in the cache, as it is now.
	pub cached: bool,
	/// The Quick Look panel shows (as of the last check).
	pub quick_look: bool,
	/// Changes can be made now (`drive:write`, signed in, online).
	pub can_write: bool,
	/// Files can be uploaded (`drive:write`, signed in; offline they wait).
	pub can_upload: bool,
	/// New folders and uploads can go into the place on screen.
	pub takes_new: bool,
	/// What the chosen item allows.
	pub allowed: Allowed,
	/// ⌘Z has a change to take back.
	pub can_undo: bool,
	/// A name is being typed, or a sheet is open: Drive's own keys wait.
	pub editing: bool,
	/// The account has uploads to show.
	pub transfers: bool,
	/// The list of uploads is open.
	pub transfers_open: bool,
}

fn active(cx: &App) -> Option<Entity<DriveView>> {
	cx.try_global::<ActiveDrive>().and_then(|active| active.view.as_ref()).and_then(WeakEntity::upgrade)
}

/// What the window's Drive shows, or None without one.
pub fn state(cx: &App) -> Option<DriveState> {
	let active = cx.try_global::<ActiveDrive>()?;
	active.view.as_ref()?.upgrade()?;
	Some(active.state)
}

/// Runs `f` on the window's Drive once the current update is done (a key runs a command while its window is being
/// updated).
pub fn with_drive(cx: &mut App, f: impl FnOnce(&mut DriveView, &mut Window, &mut Context<DriveView>) + 'static) {
	let (Some(view), Some(window)) = (active(cx), cx.active_window()) else { return };
	cx.defer(move |cx| {
		window.update(cx, |_, window, cx| view.update(cx, |view, cx| f(view, window, cx))).ok();
	});
}

/// Chooses the item with this id in the window's Drive when it is listed (the smoke run).
pub fn choose(cx: &mut App, id: &str) -> bool {
	let Some(view) = active(cx) else { return false };
	view.update(cx, |view, cx| view.choose_id(id, cx))
}

/// What the window's Drive read and holds, said for a smoke run that waited in vain.
pub fn diagnostics(cx: &App) -> String {
	let Some(view) = active(cx) else { return "no Drive".into() };
	let view = view.read(cx);
	format!(
		"place {:?}, listed {:?}, reads asked {} applied {}{}, drawn {} times, shown {}, Quick Look answered {:?}, \
		 visible {} ({}){}",
		view.place,
		view.listed.as_ref().map(|listed| (&listed.place, listed.rows.len(), listed.found)),
		view.reads_asked,
		view.reads_applied,
		view.read_error.as_deref().map(|error| format!(", error {error}")).unwrap_or_default(),
		view.renders,
		view.shown,
		view.quick_look_answer,
		cx.global::<AppState>().platform.quick_look_visible(),
		cx.global::<AppState>().platform.quick_look_report(),
		view.problem.as_deref().map(|problem| format!(", problem {problem}")).unwrap_or_default(),
	)
}

/// A list as read from the cache.
struct Listed {
	place: Place,
	/// The search it answers, when one was typed.
	search: Option<String>,
	/// As shown: the cache's list with the changes not yet in it laid over (`write::relist`).
	items: Arc<Vec<Item>>,
	ranks: Arc<Ranks>,
	/// Indexes into `items`, in the order shown.
	rows: Vec<u32>,
	/// As the cache has it, and its ranks.
	base: Arc<Vec<Item>>,
	base_ranks: Arc<Ranks>,
	/// When the cache last checked the place with the server (Unix seconds; None for a search).
	fetched_at: Option<i64>,
	order: Order,
	path: Vec<Crumb>,
	role: String,
	/// The cache holds a list for the place (else it is still being fetched).
	found: bool,
	complete: bool,
}

/// One read of the cache.
struct Read {
	listed: Listed,
	cached: HashSet<String>,
	usage: Option<Usage>,
}

/// What to do with a file once it is on disk.
#[derive(Clone, Debug)]
enum After {
	QuickLook(Option<Instant>),
	Open,
	Reveal,
	SaveTo(PathBuf),
}

struct Download {
	/// Which transfer this is: a cancelled one's answer for the same file must not end the one that replaced it.
	serial: u64,
	item: Item,
	progress: Arc<Progress>,
	/// What to do with the file once it is in, in the order asked (Quick Look, then Download To… for the same file
	/// while it downloads, say): one transfer serves them all.
	then: Vec<After>,
	_task: Task<()>,
	_ticker: Task<()>,
}

pub struct DriveView {
	host: ModuleHost,
	focus: FocusHandle,
	log: Rc<TimingLog>,
	zone: Zone,
	/// The place on screen, and the view it belongs to (for the breadcrumb and ⌘↑ at the top of a folder).
	place: Place,
	root: View,
	order: Order,
	listed: Option<Listed>,
	/// The files whose downloaded copy is current.
	cached: HashSet<String>,
	usage: Option<Usage>,
	/// The chosen item: its id, and its row while it is listed.
	chosen: Option<String>,
	chosen_row: Option<usize>,
	scroll: UniformListScrollHandle,
	search: Entity<TextField>,
	search_pause: Option<Task<()>>,
	download: Option<Download>,
	/// Transfers another one took the place of that still carry a Download To… the person confirmed: they go on (only
	/// their saves) instead of being cancelled.
	saving: Vec<Download>,
	downloads_started: u64,
	/// A word about the last thing that went wrong (a download, a save), until the next action.
	problem: Option<String>,
	/// A word about the last thing done (a save), until the next action.
	notice: Option<String>,
	shown: bool,
	reading: Option<Task<()>>,
	read_generation: u64,
	reads_asked: u32,
	reads_applied: u32,
	read_error: Option<String>,
	renders: u32,
	/// When Drive was asked for (⌘3, `g f`, a click), until its place is drawn.
	opened_at: Option<Instant>,
	/// When a folder was asked for, until it is drawn.
	folder_at: Option<Instant>,
	/// Measurements that end when the next frame is drawn (metric, start, detail).
	frame_metrics: Vec<(Metric, Instant, String)>,
	quick_look_watch: Option<Task<()>>,
	quick_look: bool,
	/// What the platform answered the last time it was asked to show Quick Look (diagnostics).
	quick_look_answer: Option<bool>,
	/// Changes shown before the cache has them (`kite_core::drive::edit`).
	edits: Vec<Edit>,
	/// Changes and batches made, for their serials.
	writes: u64,
	undo: Vec<write::Undo>,
	toast: Option<write::Toast>,
	renaming: Option<write::Renaming>,
	dialog: Option<Dialog>,
	/// The server said this sign-in may not write (a 403 for `drive:write`).
	read_only: bool,
	/// The list of uploads is open.
	transfers_open: bool,
	/// The uploads were looked at since the last batch was added.
	transfers_seen: bool,
	/// Redraws an upload's progress while one is sent.
	upload_ticker: Option<Task<()>>,
	_subscriptions: Vec<Subscription>,
}

impl DriveView {
	fn new(host: ModuleHost, window: &mut Window, cx: &mut Context<Self>) -> DriveView {
		let search = cx.new(|cx| TextField::new("Search Drive", "Search Drive", cx).clearable());
		let subscriptions = vec![
			cx.subscribe_in(&host.events, window, |view: &mut DriveView, _, event: &ModuleEvent, window, cx| {
				match *event {
					ModuleEvent::Tell(drive::NAME, ref text) => view.say(text, None, cx),
					ModuleEvent::Changed(drive::NAME) => view.read(cx),
					ModuleEvent::Shown(drive::NAME) => view.on_shown(window, cx),
					ModuleEvent::Hidden(drive::NAME) => view.on_hidden(cx),
					_ => {}
				}
			}),
			cx.subscribe_in(&search, window, |view: &mut DriveView, _, event: &TextFieldEvent, window, cx| {
				view.on_search_field(*event, window, cx);
			}),
			cx.observe_global::<DriveUploads>(|view: &mut DriveView, cx| view.on_uploads(cx)),
		];
		let mut view = DriveView {
			log: cx.global::<AppState>().log.clone(),
			host,
			focus: cx.focus_handle(),
			zone: Zone::system(),
			place: Place::View(View::Mine),
			root: View::Mine,
			order: Order::default_for(View::Mine),
			listed: None,
			cached: HashSet::new(),
			usage: None,
			chosen: None,
			chosen_row: None,
			scroll: UniformListScrollHandle::new(),
			search,
			search_pause: None,
			download: None,
			saving: Vec::new(),
			downloads_started: 0,
			problem: None,
			notice: None,
			shown: false,
			reading: None,
			read_generation: 0,
			reads_asked: 0,
			reads_applied: 0,
			read_error: None,
			renders: 0,
			opened_at: Some(Instant::now()),
			folder_at: None,
			frame_metrics: Vec::new(),
			quick_look_watch: None,
			quick_look: false,
			quick_look_answer: None,
			edits: Vec::new(),
			writes: 0,
			undo: Vec::new(),
			toast: None,
			renaming: None,
			dialog: None,
			read_only: false,
			transfers_open: false,
			transfers_seen: true,
			upload_ticker: None,
			_subscriptions: subscriptions,
		};
		view.read(cx);
		view
	}

	// MARK: Shown and hidden

	fn on_shown(&mut self, window: &mut Window, cx: &mut Context<Self>) {
		self.shown = true;
		self.opened_at.get_or_insert_with(Instant::now);
		window.focus(&self.focus, cx);
		self.host.send(NAME, sync::visible(true));
		self.host.send(NAME, sync::open(&self.place));
		self.read(cx);
	}

	fn on_hidden(&mut self, cx: &mut Context<Self>) {
		self.shown = false;
		self.opened_at = None;
		self.host.send(NAME, sync::visible(false));
		self.close_quick_look(cx);
		cx.notify();
	}

	// MARK: Reading the cache

	fn search_text(&self, cx: &App) -> Option<String> {
		let text = self.search.read(cx).text().trim().to_string();
		(!text.is_empty()).then_some(text)
	}

	/// Reads the place (or what the search finds), its sort ranks and the downloaded files off the UI thread.
	fn read(&mut self, cx: &mut Context<Self>) {
		self.read_generation += 1;
		self.reads_asked += 1;
		let generation = self.read_generation;
		let (database, place, order, search) =
			(self.host.database.clone(), self.place.clone(), self.order, self.search_text(cx));
		self.reading = Some(cx.spawn(async move |this, cx| {
			let read = cx.background_executor().spawn(async move { read_cache(&database, place, order, search) }).await;
			this.update(cx, |view, cx| match read {
				Ok(read) if generation == view.read_generation => view.apply(read, cx),
				Ok(_) => {}
				Err(error) => {
					eprintln!("kite-drive: {error}");
					view.read_error = Some(error);
					cx.notify();
				}
			})
			.ok();
		}));
	}

	fn apply(&mut self, read: Read, cx: &mut Context<Self>) {
		self.reads_applied += 1;
		let Read { mut listed, cached, usage } = read;
		// A folder the cache listed before and no longer has is gone (deleted, or no longer shared): go up.
		if let Place::Folder(_) = &listed.place
			&& !listed.found
			&& listed.search.is_none()
			&& self.listed.as_ref().is_some_and(|before| before.place == listed.place && before.found)
		{
			let path = self.listed.as_ref().map(|before| before.path.clone()).unwrap_or_default();
			self.go_up_from(&path, cx);
			self.problem = Some("That folder is no longer in Drive.".into());
			return;
		}
		// Sorted again when the order changed while the cache was read.
		if listed.order != self.order {
			listed.rows = sort::sorted(&listed.items, &listed.ranks, self.order);
			listed.order = self.order;
		}
		if listed.found && listed.search.is_none() {
			self.root = root_of(&listed.place, &listed.role, self.root);
		}
		self.cached = cached;
		if usage.is_some() {
			self.usage = usage;
		}
		let place_changed = self.listed.as_ref().is_none_or(|before| before.place != listed.place);
		self.listed = Some(listed);
		self.relist(cx);
		// The item whose name is being typed went (moved or deleted elsewhere): the typing stops.
		if let Some(renaming) = &self.renaming
			&& !renaming.new
			&& self.chosen.as_deref() != Some(renaming.id.as_str())
		{
			self.end_rename(cx);
		}
		if place_changed {
			self.scroll.scroll_to_item(self.chosen_row.unwrap_or(0), ScrollStrategy::Nearest);
		}
		// A folder drawn from the cache (7.6: 50 ms); one the cache did not hold yet waited on the server, which
		// this does not measure.
		if let Some(started) = self.folder_at.take()
			&& self.listed.as_ref().is_some_and(|listed| listed.found && listed.search.is_none())
		{
			let detail = self.detail("from=cache", cx);
			self.frame_metrics.push((Metric::DriveFolder, started, detail));
		}
		self.publish_state(cx);
		cx.notify();
	}

	/// Finds the chosen item's row again after the list changed (it may have moved, or gone).
	fn find_chosen(&mut self) {
		self.chosen_row = match (&self.chosen, &self.listed) {
			(Some(id), Some(listed)) => listed.rows.iter().position(|&index| listed.items[index as usize].id == *id),
			_ => None,
		};
		if self.chosen_row.is_none() {
			self.chosen = None;
		}
	}

	fn detail(&self, extra: &str, cx: &App) -> String {
		let kind = &cx.global::<AppState>().launch_kind;
		let rows = self.listed.as_ref().map_or(0, |listed| listed.rows.len());
		format!("kind={kind};place={};rows={rows};{extra}", place_label(&self.place))
	}

	// MARK: Places

	/// Shows a place: drawn from the cache, and checked with the server meanwhile.
	fn go(&mut self, place: Place, cx: &mut Context<Self>) {
		self.problem = None;
		self.notice = None;
		if let Place::View(view) = place {
			self.root = view;
			self.order = Order::default_for(view);
		}
		if matches!(place, Place::Folder(_)) {
			self.folder_at = Some(Instant::now());
		}
		self.place = place;
		self.chosen = None;
		self.chosen_row = None;
		// A search still waiting for its pause goes too, or it would be sent after this one.
		self.search_pause = None;
		if self.search_text(cx).is_some() {
			self.search.update(cx, |field, cx| field.set_text("", cx));
			self.host.send(NAME, sync::search(""));
		}
		self.host.send(NAME, sync::open(&self.place));
		self.read(cx);
		self.publish_state(cx);
		cx.notify();
	}

	pub fn show_view(&mut self, view: View, cx: &mut Context<Self>) {
		self.go(Place::View(view), cx);
	}

	pub fn show_mine(&mut self, _: &mut Window, cx: &mut Context<Self>) {
		self.show_view(View::Mine, cx);
	}

	pub fn show_recent(&mut self, _: &mut Window, cx: &mut Context<Self>) {
		self.show_view(View::Recent, cx);
	}

	pub fn show_shared(&mut self, _: &mut Window, cx: &mut Context<Self>) {
		self.show_view(View::Shared, cx);
	}

	pub fn show_trash(&mut self, _: &mut Window, cx: &mut Context<Self>) {
		self.show_view(View::Trash, cx);
	}

	/// ⌘↑: the folder above, or the view at the top.
	pub fn go_up(&mut self, _: &mut Window, cx: &mut Context<Self>) {
		let path = self.listed.as_ref().filter(|listed| listed.place == self.place).map(|listed| listed.path.clone());
		self.go_up_from(&path.unwrap_or_default(), cx);
	}

	fn go_up_from(&mut self, path: &[Crumb], cx: &mut Context<Self>) {
		let Place::Folder(id) = &self.place else { return };
		let id = id.clone();
		// The path ends with the folder itself.
		let above = match path.iter().position(|crumb| crumb.id == id) {
			Some(at) if at > 0 => Some(path[at - 1].id.clone()),
			_ => None,
		};
		let (place, chosen) = match above {
			Some(parent) => (Place::Folder(parent), id),
			None => (Place::View(self.root), id),
		};
		self.go(place, cx);
		// The folder just left stays chosen, as in Finder.
		self.chosen = Some(chosen);
	}

	/// ⌘↓, ⌘O, a double click: a folder opens here, a file in its own app.
	pub fn open_chosen(&mut self, window: &mut Window, cx: &mut Context<Self>) {
		let Some(item) = self.chosen_item(cx) else { return };
		self.open_item(item, window, cx);
	}

	fn open_item(&mut self, item: Item, _: &mut Window, cx: &mut Context<Self>) {
		if item.is_folder() {
			if item.trashed_at.is_some() {
				self.problem = Some("Restore the folder to open it.".into());
				cx.notify();
				return;
			}
			self.go(Place::Folder(item.id), cx);
		} else {
			self.with_file(item, After::Open, cx);
		}
	}

	// MARK: Choosing

	/// The listing on screen, the only one whose rows can be chosen or opened: a search's while a search is typed,
	/// else the place's. None while the read of a new place is out, so the rows of the place left behind (hidden by
	/// then) can no longer be chosen in it.
	fn current(&self, cx: &App) -> Option<&Listed> {
		let searching = self.search_text(cx).is_some();
		self.listed
			.as_ref()
			.filter(|listed| if listed.search.is_some() { searching } else { listed.place == self.place })
	}

	fn chosen_item(&self, cx: &App) -> Option<Item> {
		let (listed, row) = (self.current(cx)?, self.chosen_row?);
		Some(listed.items[*listed.rows.get(row)? as usize].clone())
	}

	fn choose_row(&mut self, row: usize, cx: &mut Context<Self>) {
		let Some(id) = self
			.current(cx)
			.and_then(|listed| listed.rows.get(row).map(|&index| listed.items[index as usize].id.clone()))
		else {
			return;
		};
		self.chosen = Some(id);
		self.chosen_row = Some(row);
		self.problem = None;
		self.notice = None;
		self.scroll.scroll_to_item(row, ScrollStrategy::Nearest);
		// Quick Look follows the choice, as in Finder; a file it would not show (one that can run code goes to
		// Finder instead) closes it rather than showing Finder at every step.
		if self.quick_look {
			match self.chosen_item(cx) {
				Some(item) if !item.is_folder() && opening(&item).is_err() => self.close_quick_look(cx),
				_ => self.preview_chosen(None, cx),
			}
		}
		self.publish_state(cx);
		cx.notify();
	}

	fn choose_id(&mut self, id: &str, cx: &mut Context<Self>) -> bool {
		let row = self
			.current(cx)
			.and_then(|listed| listed.rows.iter().position(|&index| listed.items[index as usize].id == id));
		if let Some(row) = row {
			self.choose_row(row, cx);
		}
		row.is_some()
	}

	fn step(&mut self, forward: bool, cx: &mut Context<Self>) {
		let rows = self.current(cx).map_or(0, |listed| listed.rows.len());
		if rows == 0 {
			return;
		}
		let next = match (self.chosen_row, forward) {
			(None, true) => 0,
			(None, false) => rows - 1,
			(Some(row), true) => (row + 1).min(rows - 1),
			(Some(row), false) => row.saturating_sub(1),
		};
		self.choose_row(next, cx);
	}

	pub fn next(&mut self, _: &mut Window, cx: &mut Context<Self>) {
		self.step(true, cx);
	}

	pub fn previous(&mut self, _: &mut Window, cx: &mut Context<Self>) {
		self.step(false, cx);
	}

	fn on_row_click(&mut self, row: usize, event: &ClickEvent, window: &mut Window, cx: &mut Context<Self>) {
		// A name being typed for another row is kept, as in Finder when you click elsewhere.
		let clicked = self
			.current(cx)
			.and_then(|listed| listed.rows.get(row).map(|&index| listed.items[index as usize].id.clone()));
		if let Some(renaming) = &self.renaming {
			if Some(&renaming.id) == clicked.as_ref() {
				return;
			}
			self.commit_rename(window, cx);
		}
		self.choose_row(row, cx);
		window.focus(&self.focus, cx);
		if event.click_count() >= 2 {
			self.open_chosen(window, cx);
		}
	}

	/// `⎋`: closes Quick Look, else clears the search, else forgets the choice.
	pub fn close(&mut self, window: &mut Window, cx: &mut Context<Self>) {
		if self.dialog.is_some() {
			self.close_dialog(window, cx);
		} else if self.renaming.is_some() {
			self.end_rename(cx);
			window.focus(&self.focus, cx);
		} else if self.transfers_open {
			self.transfers_open = false;
		} else if self.quick_look || cx.global::<AppState>().platform.quick_look_visible() {
			self.close_quick_look(cx);
		} else if self.search_text(cx).is_some() {
			self.clear_search(window, cx);
		} else {
			self.chosen = None;
			self.chosen_row = None;
		}
		self.publish_state(cx);
		cx.notify();
	}

	// MARK: Sorting

	/// Sorts by a column (a header click, or its command): again on the same column reverses it.
	pub fn sort_by(&mut self, column: Column, cx: &mut Context<Self>) {
		let started = Instant::now();
		self.order = self.order.clicked(column);
		if let Some(listed) = &mut self.listed {
			listed.rows = sort::sorted(&listed.items, &listed.ranks, self.order);
			listed.order = self.order;
			let rows = listed.rows.len();
			self.find_chosen();
			let detail = self.detail(&format!("column={};rows={rows}", column.title().to_lowercase()), cx);
			self.frame_metrics.push((Metric::DriveSortFrame, started, detail));
		}
		cx.notify();
	}

	pub fn sort_name(&mut self, _: &mut Window, cx: &mut Context<Self>) {
		self.sort_by(Column::Name, cx);
	}

	pub fn sort_owner(&mut self, _: &mut Window, cx: &mut Context<Self>) {
		self.sort_by(Column::Owner, cx);
	}

	pub fn sort_modified(&mut self, _: &mut Window, cx: &mut Context<Self>) {
		self.sort_by(Column::Modified, cx);
	}

	pub fn sort_size(&mut self, _: &mut Window, cx: &mut Context<Self>) {
		self.sort_by(Column::Size, cx);
	}

	// MARK: Search

	pub fn focus_search(&mut self, window: &mut Window, cx: &mut Context<Self>) {
		let focus = self.search.read(cx).focus_handle(cx);
		window.focus(&focus, cx);
		cx.notify();
	}

	fn clear_search(&mut self, window: &mut Window, cx: &mut Context<Self>) {
		self.search.update(cx, |field, cx| field.set_text("", cx));
		self.search_pause = None;
		self.host.send(NAME, sync::search(""));
		window.focus(&self.focus, cx);
		self.read(cx);
	}

	fn on_search_field(&mut self, event: TextFieldEvent, window: &mut Window, cx: &mut Context<Self>) {
		match event {
			TextFieldEvent::Changed => {
				if !self.search.read(cx).composing() {
					self.run_search(cx);
				}
			}
			TextFieldEvent::Submit => {
				if self.chosen_row.is_none() {
					self.step(true, cx);
				}
				window.focus(&self.focus, cx);
			}
			TextFieldEvent::Cancel => {
				if self.search_text(cx).is_none() {
					window.focus(&self.focus, cx);
				} else {
					self.clear_search(window, cx);
				}
			}
			TextFieldEvent::Down => self.step(true, cx),
			TextFieldEvent::Up => self.step(false, cx),
		}
	}

	/// What the cache has at once, and the server's answer once typing pauses.
	fn run_search(&mut self, cx: &mut Context<Self>) {
		self.chosen = None;
		self.chosen_row = None;
		self.read(cx);
		let text = self.search_text(cx).unwrap_or_default();
		if text.is_empty() {
			self.search_pause = None;
			self.host.send(NAME, sync::search(""));
			return;
		}
		self.search_pause = Some(cx.spawn(async move |this, cx| {
			cx.background_executor().timer(SEARCH_PAUSE).await;
			this.update(cx, |view, _| view.host.send(NAME, sync::search(&text))).ok();
		}));
	}

	// MARK: Files

	/// Space: Quick Look of the chosen file (downloaded first when the cache has no current copy), or closes it. What
	/// decides is whether this view showed it (its flag, which also follows the panel closing on its own):
	/// a panel closed a moment ago can still say it is visible.
	pub fn quick_look(&mut self, _: &mut Window, cx: &mut Context<Self>) {
		if self.quick_look {
			self.close_quick_look(cx);
			return;
		}
		self.preview_chosen(Some(Instant::now()), cx);
	}

	fn preview_chosen(&mut self, started: Option<Instant>, cx: &mut Context<Self>) {
		let Some(item) = self.chosen_item(cx).filter(|item| !item.is_folder()) else { return };
		self.with_file(item, After::QuickLook(started), cx);
	}

	fn close_quick_look(&mut self, cx: &mut Context<Self>) {
		cx.global::<AppState>().platform.close_quick_look();
		self.quick_look_watch = None;
		self.quick_look = false;
		// A preview still downloading would open the panel again once in; the file still comes, and saves stay.
		for download in self.download.iter_mut().chain(self.saving.iter_mut()) {
			download.then.retain(|then| !matches!(then, After::QuickLook(_)));
		}
		self.publish_state(cx);
	}

	pub fn download_to(&mut self, _: &mut Window, cx: &mut Context<Self>) {
		let Some(item) = self.chosen_item(cx).filter(|item| !item.is_folder()) else { return };
		let folder = std::env::var_os("HOME").map(|home| PathBuf::from(home).join("Downloads")).unwrap_or_default();
		let answer = cx.prompt_for_new_path(&folder, Some(&item.name));
		cx.spawn(async move |this, cx| {
			let Ok(Ok(Some(target))) = answer.await else { return };
			this.update(cx, |view, cx| view.with_file(item, After::SaveTo(target), cx)).ok();
		})
		.detach();
	}

	pub fn show_in_finder(&mut self, _: &mut Window, cx: &mut Context<Self>) {
		let Some(item) = self.chosen_item(cx).filter(|item| !item.is_folder()) else { return };
		self.with_file(item, After::Reveal, cx);
	}

	pub fn open_in_browser(&mut self, _: &mut Window, cx: &mut Context<Self>) {
		let path = match (self.chosen_item(cx), &self.place) {
			(Some(item), _) => item.browser_path(),
			(None, Place::Folder(id)) => format!("/drive/f/{}", url_component(id)),
			(None, _) => self.root.browser_path().to_string(),
		};
		let url = format!("{}{path}", self.host.record.server.trim_end_matches('/'));
		if url.starts_with("https://") || url.starts_with("http://") {
			cx.open_url(&url);
		}
	}

	pub fn refresh(&mut self, _: &mut Window, _: &mut Context<Self>) {
		self.host.send(NAME, sync::refresh());
	}

	fn cache_folder(&self) -> Option<PathBuf> {
		kite_core::paths::drive_cache(&self.host.record.id)
	}

	/// Runs `then` on the file's downloaded copy, downloading it first when the cache has none that is current.
	fn with_file(&mut self, item: Item, then: After, cx: &mut Context<Self>) {
		self.problem = None;
		self.notice = None;
		let Some(cache) = self.cache_folder() else {
			self.problem = Some("There is no folder to keep downloads in.".into());
			cx.notify();
			return;
		};
		let path = drive::download::file_path(&cache, &item);
		if self.cached.contains(&item.id) && path.is_file() {
			self.host.send(NAME, sync::opened(&item.id));
			self.finish(&item, &path, then, cx);
			return;
		}
		// The demo and a benchmark's cached account have no credentials: nothing is downloaded there.
		let Some(credentials) = self.host.credentials.clone() else {
			self.problem = Some("Files open once you are signed in.".into());
			cx.notify();
			return;
		};
		if let Some(download) =
			self.download.iter_mut().chain(self.saving.iter_mut()).find(|download| download.item.id == item.id)
		{
			download.then.push(then);
			return;
		}
		let downloader = Downloader {
			origin: self.host.record.server.clone(),
			credentials,
			transport: cx.global::<AppState>().transport.clone(),
		};
		let progress = Arc::new(Progress::default());
		if let Some(mut previous) = self.download.take() {
			// A Download To… the person confirmed goes on; a preview or an opening for a file left behind does not.
			previous.then.retain(|then| matches!(then, After::SaveTo(_)));
			if previous.then.is_empty() {
				previous.progress.cancel.store(true, Ordering::Relaxed);
			} else {
				self.saving.push(previous);
			}
		}
		self.downloads_started += 1;
		let serial = self.downloads_started;
		let task = {
			let (item, progress) = (item.clone(), progress.clone());
			cx.spawn(async move |this, cx| {
				let (sender, receiver) = futures::channel::oneshot::channel();
				let fetched = item.clone();
				std::thread::spawn(move || {
					let _ = sender.send(downloader.fetch(&cache, &fetched, &progress));
				});
				let outcome = receiver.await.unwrap_or(Err(DownloadError::Cancelled));
				this.update(cx, |view, cx| view.downloaded(serial, item, outcome, cx)).ok();
			})
		};
		let ticker = cx.spawn(async move |this, cx| {
			loop {
				cx.background_executor().timer(PROGRESS_TICK).await;
				let going = this
					.update(cx, |view, cx| {
						cx.notify();
						view.download.is_some() || !view.saving.is_empty()
					})
					.unwrap_or(false);
				if !going {
					break;
				}
			}
		});
		self.download = Some(Download { serial, item, progress, then: vec![then], _task: task, _ticker: ticker });
		cx.notify();
	}

	fn downloaded(
		&mut self,
		serial: u64,
		item: Item,
		outcome: Result<Downloaded, DownloadError>,
		cx: &mut Context<Self>,
	) {
		// A transfer another one replaced was cancelled, unless it carried a save; what else it was asked to do
		// went with it.
		let thens = match self.download.take_if(|download| download.serial == serial) {
			Some(download) => download.then,
			None => match self.saving.iter().position(|download| download.serial == serial) {
				Some(index) => self.saving.remove(index).then,
				None => Vec::new(),
			},
		};
		match outcome {
			Ok(file) => {
				self.host.send(NAME, sync::cached(&item.id, &file.etag, &file.path, file.bytes));
				self.cached.insert(item.id.clone());
				for then in thens {
					// Quick Look that was asked for another file meanwhile does not jump back.
					let stale = matches!(then, After::QuickLook(_)) && self.chosen.as_deref() != Some(item.id.as_str());
					if !stale {
						self.finish(&item, &file.path, then, cx);
					}
				}
			}
			Err(DownloadError::Cancelled) => {}
			Err(DownloadError::Gone) => {
				self.problem = Some(format!("{} is no longer in Drive.", item.name));
				self.host.send(NAME, sync::refresh());
			}
			Err(DownloadError::Auth(_)) => self.problem = Some("Sign in again to open files.".into()),
			Err(error) => {
				eprintln!("kite-drive: downloading {}: {error}", item.id);
				self.problem = Some(format!("{} could not be downloaded. Try again.", item.name));
			}
		}
		self.publish_state(cx);
		cx.notify();
	}

	fn finish(&mut self, item: &Item, path: &Path, then: After, cx: &mut Context<Self>) {
		let (then, notice) = showing(item, then);
		if notice.is_some() {
			self.notice = notice;
		}
		match then {
			After::QuickLook(started) => {
				let platform = cx.global::<AppState>().platform.clone();
				let shown = platform.quick_look(&[path.to_path_buf()], 0);
				self.quick_look_answer = Some(shown);
				if shown {
					self.quick_look = true;
					self.watch_quick_look(started, cx);
				} else {
					// No Quick Look here (a platform without it): its own app instead.
					self.open_downloaded(item, path, cx);
				}
			}
			After::Open => self.open_downloaded(item, path, cx),
			After::Reveal => cx.reveal_path(path),
			After::SaveTo(target) => {
				let (source, name) = (path.to_path_buf(), item.name.clone());
				cx.spawn(async move |this, cx| {
					let copied = cx
						.background_executor()
						.spawn({
							let target = target.clone();
							// The copy is from the internet too (fs::copy keeps the mark; this covers a copy that did not).
							async move { std::fs::copy(&source, &target).and_then(|_| download::quarantine(&target)) }
						})
						.await;
					this.update(cx, |view, cx| {
						match copied {
							Ok(_) => view.notice = Some(format!("Saved {name} to {}.", folder_name(&target))),
							Err(error) => view.problem = Some(format!("{name} could not be saved: {error}.")),
						}
						cx.notify();
					})
					.ok();
				})
				.detach();
			}
		}
		self.publish_state(cx);
		cx.notify();
	}

	/// Opens a downloaded file in its own app, unless it can run code or hide other files ([`opening`]): that one is
	/// shown in Finder with a word on why, where Gatekeeper checks it when the person opens it.
	fn open_downloaded(&mut self, item: &Item, path: &Path, cx: &mut Context<Self>) {
		// A copy downloaded before downloads were quarantined gets its mark now.
		if let Err(error) = download::quarantine(path) {
			eprintln!("kite-drive: marking {} as downloaded: {error}", item.id);
		}
		match opening(item) {
			Ok(()) => cx.open_with_system(path),
			Err(notice) => {
				cx.reveal_path(path);
				self.notice = Some(notice);
			}
		}
	}

	/// Records `drive_quick_look` once the panel is on screen (when `started` says since when), and keeps
	/// [`DriveState::quick_look`] current until it closes, whether by a key here or in the panel.
	fn watch_quick_look(&mut self, started: Option<Instant>, cx: &mut Context<Self>) {
		let kind = cx.global::<AppState>().launch_kind.clone();
		let asked = Instant::now();
		self.quick_look_watch = Some(cx.spawn(async move |this, cx| {
			let platform = cx.update(|cx| cx.global::<AppState>().platform.clone());
			let mut seen = false;
			loop {
				let visible = platform.quick_look_visible();
				if visible && !seen {
					seen = true;
					if let Some(started) = started {
						let ms = started.elapsed().as_secs_f64() * 1000.0;
						this.update(cx, |view, _| {
							view.log.record(Metric::DriveQuickLook, ms, &format!("kind={kind}"));
						})
						.ok();
					}
				}
				if (seen && !visible) || (!seen && asked.elapsed() > QUICK_LOOK_WAIT) {
					this.update(cx, |view, cx| {
						view.quick_look = false;
						view.publish_state(cx);
					})
					.ok();
					break;
				}
				let wait = if seen { Duration::from_millis(250) } else { Duration::from_millis(2) };
				cx.background_executor().timer(wait).await;
			}
		}));
	}

	/// What the registry's enabled checks read ([`state`]): published as it changes and with every frame.
	fn publish_state(&self, cx: &mut Context<Self>) {
		let chosen = self.chosen_item(cx);
		let file = chosen.as_ref().is_some_and(|item| !item.is_folder());
		let state = DriveState {
			ready: self
				.listed
				.as_ref()
				.is_some_and(|listed| listed.place == self.place && (listed.found || listed.search.is_some())),
			rows: self.current(cx).map_or(0, |listed| listed.rows.len()),
			in_folder: matches!(self.place, Place::Folder(_)),
			searching: self.listed.as_ref().is_some_and(|listed| listed.search.is_some()),
			chosen: chosen.is_some(),
			file,
			cached: file && chosen.as_ref().is_some_and(|item| self.cached.contains(&item.id)),
			quick_look: self.quick_look,
			can_write: self.write_refusal(cx).is_none(),
			can_upload: self.upload_refusal().is_none(),
			takes_new: self.new_items_go(cx).is_some(),
			// A stand-in for a folder still being made allows nothing yet.
			allowed: chosen.as_ref().filter(|item| !item.id.starts_with("new:")).map(Allowed::of).unwrap_or_default(),
			can_undo: !self.undo.is_empty(),
			editing: self.renaming.is_some() || self.dialog.is_some(),
			transfers: cx.try_global::<DriveUploads>().is_some_and(|uploads| !uploads.snapshot.transfers.is_empty()),
			transfers_open: self.transfers_open,
		};
		let id = cx.entity_id();
		if let Some(active) = cx.try_global::<ActiveDrive>()
			&& active.view.as_ref().is_some_and(|view| view.entity_id() == id)
			&& active.state != state
		{
			cx.global_mut::<ActiveDrive>().state = state;
		}
	}
}

impl DriveView {
	/// The account's uploads changed: redrawn, with a ticker while one is sent (its bytes move between the engine's
	/// words).
	fn on_uploads(&mut self, cx: &mut Context<Self>) {
		let sending = cx
			.try_global::<DriveUploads>()
			.is_some_and(|uploads| uploads.snapshot.transfers.iter().any(|shown| shown.running));
		if sending && self.upload_ticker.is_none() {
			self.upload_ticker = Some(cx.spawn(async move |this, cx| {
				loop {
					cx.background_executor().timer(PROGRESS_TICK).await;
					let going = this
						.update(cx, |view, cx| {
							let going = cx
								.try_global::<DriveUploads>()
								.is_some_and(|uploads| uploads.snapshot.transfers.iter().any(|shown| shown.running));
							if view.shown {
								cx.notify();
							}
							if !going {
								view.upload_ticker = None;
							}
							going
						})
						.unwrap_or(false);
					if !going {
						break;
					}
				}
			}));
		}
		self.publish_state(cx);
		cx.notify();
	}
}

/// One read of the cache: the place's list (or what a search finds), sorted, and which files are downloaded.
fn read_cache(database: &Path, place: Place, order: Order, search: Option<String>) -> Result<Read, String> {
	let store = Store::open(database, true).map_err(|error| format!("opening the cache: {error}"))?;
	let listing = match &search {
		Some(text) => Some(Listing {
			items: store::search(&store.conn, text, store::SEARCH_MAX)
				.map_err(|error| format!("searching: {error}"))?,
			complete: true,
			..Listing::default()
		}),
		None => store::listing(&store.conn, &place).map_err(|error| format!("reading the list: {error}"))?,
	};
	let found = listing.is_some();
	let listing = listing.unwrap_or_default();
	let fetched_at = (found && search.is_none()).then_some(listing.fetched_at);
	let ranks = Ranks::new(&listing.items);
	let rows = sort::sorted(&listing.items, &ranks, order);
	let cached = store::current_files(&store.conn, &listing.items).unwrap_or_default();
	let usage = store::usage(&store.conn).ok().flatten();
	let (items, ranks) = (Arc::new(listing.items), Arc::new(ranks));
	Ok(Read {
		listed: Listed {
			place,
			search,
			base: items.clone(),
			base_ranks: ranks.clone(),
			fetched_at,
			items,
			ranks,
			rows,
			order,
			path: listing.path,
			role: listing.role,
			found,
			complete: listing.complete,
		},
		cached,
		usage,
	})
}

/// The view a place belongs to: a folder the person owns is under My Drive, one shared with them under Shared.
fn root_of(place: &Place, role: &str, before: View) -> View {
	match place {
		Place::View(view) => *view,
		Place::Folder(_) if role == "owner" => View::Mine,
		Place::Folder(_) if !role.is_empty() => View::Shared,
		_ => before,
	}
}

fn place_label(place: &Place) -> String {
	match place {
		Place::View(view) => view.key().to_string(),
		Place::Folder(_) => "folder".into(),
		Place::Search => "search".into(),
	}
}

fn url_component(text: &str) -> String {
	text.bytes()
		.map(|byte| match byte {
			b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => (byte as char).to_string(),
			other => format!("%{other:02X}"),
		})
		.collect()
}

/// Where a downloaded file goes: as asked, unless it is to be opened or shown with Quick Look and [`opening`] refuses
/// it, which goes to Finder with the notice instead (the Quick Look panel offers to open the file in its own app).
fn showing(item: &Item, then: After) -> (After, Option<String>) {
	match then {
		After::QuickLook(_) | After::Open => match opening(item) {
			Ok(()) => (then, None),
			Err(notice) => (After::Reveal, Some(notice)),
		},
		then => (then, None),
	}
}

/// Whether Kite opens a file in its own app: Err with the notice for one that goes to Finder instead
/// (`drive::risk`, which also judges the name the file has on disk).
fn opening(item: &Item) -> Result<(), String> {
	match drive::risk::risk(&item.name, &item.content_type) {
		None => Ok(()),
		Some(why) => Err(format!(
			"{} is shown in Finder instead of opened, because {why}. Open it there only if you expected it.",
			item.name
		)),
	}
}

/// Whether a row can be dragged onto a folder: the person may move it (or take it out of the trash).
fn movable(item: &Item) -> bool {
	let allowed = Allowed::of(item);
	!item.id.starts_with("new:") && (allowed.move_it || allowed.restore)
}

/// Whether a row takes rows and files dropped on it: a folder the person may add to.
fn takes_drops(item: &Item) -> bool {
	item.is_folder()
		&& item.trashed_at.is_none()
		&& !item.id.starts_with("new:")
		&& matches!(item.role.as_str(), "owner" | "edit")
}

/// What a transfer's row says of it.
pub fn transfer_text(shown: &Shown, sent: u64, offline: bool) -> String {
	let folder = shown.kind == TransferKind::Folder;
	let attachment = shown.kind == TransferKind::Attachment;
	match shown.status {
		// Copied by the server: nothing to count here.
		Status::Waiting if shown.running && attachment => "Saving to Drive".into(),
		Status::Waiting if shown.running && !folder => {
			format!("{} of {}", drive::size_text(sent as i64), drive::size_text(shown.size))
		}
		Status::Waiting if shown.running => "Making the folder".into(),
		Status::Waiting if offline => "Waiting for the network".into(),
		Status::Waiting => "Waiting".into(),
		Status::Paused => "Paused".into(),
		Status::Done if folder => "Made".into(),
		Status::Done if attachment => "Saved".into(),
		Status::Done => "Uploaded".into(),
		Status::Failed if attachment => shown.error.clone().unwrap_or_else(|| "Was not saved".into()),
		Status::Failed => shown.error.clone().unwrap_or_else(|| "Did not upload".into()),
		Status::Cancelled => "Cancelled".into(),
	}
}

/// One row of the uploads list (Drive's, and Save to Drive's sheet): the name, where it is, and its controls (Pause,
/// Resume, Try Again, Cancel, and Save Anyway for an attachment the server flagged).
pub fn transfer_row(theme: &Theme, shown: &Shown, sent: u64, offline: bool) -> gpui::Stateful<gpui::Div> {
	let p = &theme.palette;
	let id = shown.id;
	let text = transfer_text(shown, sent, offline);
	let button = |key: &'static str, label: &'static str, run: fn(&Uploader, i64)| {
		kit::glass_button(theme, (key, id as u64), label, ButtonKind::Plain).on_click(move |_, _, cx| {
			if let Some(uploader) = drive_uploads::uploader(cx) {
				run(&uploader, id);
			}
		})
	};
	let flagged = shown.status == Status::Failed
		&& shown.kind == TransferKind::Attachment
		&& shown.error.as_deref() == Some(kite_core::drive::save::RISK_REFUSED);
	div()
		.id(("drive-transfer", id as u64))
		.role(Role::ListItem)
		.aria_label(SharedString::from(format!("{}, {text}", shown.name)))
		.flex()
		.items_center()
		.gap(px(8.))
		.px(px(6.))
		.py(px(4.))
		.text_size(px(12.))
		.child(
			div()
				.flex_1()
				.min_w_0()
				.flex()
				.flex_col()
				.child(div().truncate().text_color(p.ink).child(SharedString::from(shown.name.clone())))
				.child(
					div()
						.truncate()
						.text_color(if shown.status == Status::Failed { p.warn } else { p.ink_2 })
						.child(SharedString::from(text)),
				),
		)
		.when(shown.status == Status::Waiting, |row| {
			row.child(button("drive-transfer-pause", "Pause", |uploader, id| uploader.pause(id)))
		})
		.when(shown.status == Status::Paused, |row| {
			row.child(button("drive-transfer-resume", "Resume", |uploader, id| uploader.resume(id)))
		})
		.when(flagged, |row| {
			// Shows the server's reasons and the box to tick first, as the web does.
			let (name, risk) = (shown.name.clone(), shown.risk.clone());
			row.child(
				kit::glass_button(theme, ("drive-transfer-anyway", id as u64), "Save Anyway…", ButtonKind::Plain)
					.on_click(move |_, window, cx| {
						crate::drive_save::confirm_risk(id, name.clone(), risk.clone(), window, cx)
					}),
			)
		})
		.when(shown.status == Status::Failed && !flagged, |row| {
			row.child(button("drive-transfer-retry", "Try Again", |uploader, id| uploader.retry(id)))
		})
		.when(matches!(shown.status, Status::Waiting | Status::Paused), |row| {
			row.child(button("drive-transfer-cancel", "Cancel", |uploader, id| uploader.cancel(id)))
		})
}

/// A progress ring: `fraction` of it drawn over a faint track (the toolbar's uploads button).
fn ring(fraction: f32, track: gpui::Hsla, done: gpui::Hsla) -> impl IntoElement {
	canvas(
		|_, _, _| {},
		move |bounds, _, window, _| {
			let center = bounds.center();
			let radius = bounds.size.width.min(bounds.size.height) / 2. - px(1.5);
			let top = gpui::point(center.x, center.y - radius);
			let bottom = gpui::point(center.x, center.y + radius);
			let radii = gpui::point(radius, radius);
			let mut circle = gpui::PathBuilder::stroke(px(2.));
			circle.move_to(top);
			circle.arc_to(radii, px(0.), false, true, bottom);
			circle.arc_to(radii, px(0.), false, true, top);
			if let Ok(path) = circle.build() {
				window.paint_path(path, track);
			}
			let fraction = fraction.clamp(0., 1.);
			if fraction <= 0. {
				return;
			}
			let mut arc = gpui::PathBuilder::stroke(px(2.));
			arc.move_to(top);
			if fraction >= 0.999 {
				arc.arc_to(radii, px(0.), false, true, bottom);
				arc.arc_to(radii, px(0.), false, true, top);
			} else {
				let angle = fraction * std::f32::consts::TAU;
				let end = gpui::point(center.x + radius * angle.sin(), center.y - radius * angle.cos());
				arc.arc_to(radii, px(0.), fraction > 0.5, true, end);
			}
			if let Ok(path) = arc.build() {
				window.paint_path(path, done);
			}
		},
	)
	.size(px(16.))
	.flex_none()
}

fn folder_name(path: &Path) -> String {
	path.parent()
		.and_then(|folder| folder.file_name())
		.map_or_else(|| path.display().to_string(), |name| name.to_string_lossy().into_owned())
}

pub(crate) fn now_ms() -> i64 {
	std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map_or(0, |since| since.as_millis() as i64)
}

/// When an item changed, as Finder says it: "Today at 14:05", "Yesterday at 09:12", "14 Mar 2026".
fn modified_text(zone: Zone, at: i64, now: i64) -> String {
	let wall = layout::wall_time(zone, at);
	let today = layout::date_of(zone, now);
	let date = wall.date();
	let time = wall.format("%H:%M");
	match (today - date).num_days() {
		0 => format!("Today at {time}"),
		1 => format!("Yesterday at {time}"),
		_ => wall.format("%-d %b %Y").to_string(),
	}
}

fn owner_text(item: &Item) -> String {
	if item.role == "owner" || item.owner_name.is_empty() { "Me".into() } else { item.owner_name.clone() }
}

fn kind_text(item: &Item) -> String {
	if item.is_folder() {
		return "Folder".into();
	}
	match item.name.rsplit_once('.') {
		Some((_, extension)) if !extension.is_empty() && extension.len() <= 8 => {
			format!("{} file", extension.to_uppercase())
		}
		_ if !item.content_type.is_empty() => item.content_type.clone(),
		_ => "File".into(),
	}
}

/// What VoiceOver reads for a row: "name, folder|size, modified, owner".
fn spoken(item: &Item, zone: Zone, now: i64) -> SharedString {
	let what = if item.is_folder() { "folder".to_string() } else { drive::size_text(item.size) };
	SharedString::from(format!(
		"{}, {what}, modified {}, owner {}",
		item.name,
		modified_text(zone, item.updated_at, now),
		owner_text(item)
	))
}

// MARK: Drawing

impl DriveView {
	fn toolbar(&self, theme: &Theme, cx: &mut Context<Self>) -> impl IntoElement {
		let p = &theme.palette;
		let views = div()
			.id("drive-views")
			.role(Role::Group)
			.aria_label("View")
			.flex()
			.p(px(2.))
			.gap(px(2.))
			.rounded(px(theme.metrics.r_seg))
			.bg(p.segment_track)
			.children(View::ALL.into_iter().map(|view| {
				let on =
					self.place == Place::View(view) || (self.root == view && matches!(self.place, Place::Folder(_)));
				div()
					.id(SharedString::from(format!("drive-view-{}", view.key())))
					.role(Role::Button)
					.aria_label(view.title())
					.aria_selected(on)
					.px(px(12.))
					.h(px(theme.metrics.control - 4.))
					.flex()
					.items_center()
					.rounded(px(theme.metrics.r_seg - 2.))
					.text_size(px(13.))
					.cursor_pointer()
					.text_color(if on { p.ink } else { p.ink_2 })
					.when(on, |segment| segment.bg(p.segment_on).font_weight(FontWeight::MEDIUM))
					.child(view.title())
					.on_click(cx.listener(move |drive, _, _, cx| drive.show_view(view, cx)))
			}));
		div()
			.px(px(18.))
			.pt(px(14.))
			.pb(px(10.))
			.flex()
			.flex_col()
			.gap(px(10.))
			.child(
				div()
					.flex()
					.items_center()
					.gap(px(8.))
					.child(self.breadcrumb(theme, cx))
					.when_some(self.transfers_button(theme, cx), |bar, button| bar.child(button))
					.when(self.new_items_go(cx).is_some() && self.upload_refusal().is_none(), |bar| {
						bar.child(
							kit::glass_button(theme, "drive-new-folder", "New Folder", ButtonKind::Plain)
								.on_click(cx.listener(|drive, _, window, cx| drive.new_folder(window, cx))),
						)
						.child(
							kit::glass_button(theme, "drive-upload", "Upload…", ButtonKind::Plain)
								.on_click(cx.listener(|drive, _, window, cx| drive.upload(window, cx))),
						)
					})
					.child(div().id("drive-search").w(px(220.)).flex_none().child(self.search.clone())),
			)
			.child(div().flex().child(views))
	}

	fn breadcrumb(&self, theme: &Theme, cx: &mut Context<Self>) -> impl IntoElement {
		let p = &theme.palette;
		let path: Vec<Crumb> = match (&self.place, &self.listed) {
			(Place::Folder(_), Some(listed)) if listed.place == self.place => listed.path.clone(),
			_ => Vec::new(),
		};
		let searching = self.search_text(cx).is_some();
		let root = self.root;
		let mut crumbs = div()
			.id("drive-path")
			.role(Role::Group)
			.aria_label("Path")
			.flex_1()
			.min_w_0()
			.flex()
			.items_center()
			.gap(px(4.))
			.overflow_hidden()
			.text_size(px(17.))
			.font_weight(FontWeight::BOLD)
			.text_color(p.ink);
		if searching {
			return crumbs.child(div().truncate().child("Search"));
		}
		let last = path.len();
		let lit = p.row_open;
		crumbs = crumbs.child(
			div()
				.id("drive-crumb-root")
				.role(Role::Button)
				.aria_label(root.title())
				.flex_none()
				.cursor_pointer()
				.rounded(px(4.))
				.when(last > 0, |crumb| crumb.text_color(p.ink_2))
				.child(root.title())
				.on_click(cx.listener(move |drive, _, _, cx| drive.show_view(root, cx)))
				// A row dropped on My Drive goes to its top.
				.when(root == View::Mine, |crumb| {
					crumb.drag_over::<Dragged>(move |style, _, _, _| style.bg(lit)).on_drop(cx.listener(
						|drive, dragged: &Dragged, _, cx| {
							drive.drop_on(dragged, None, View::Mine.title().to_string(), cx);
						},
					))
				}),
		);
		for (index, crumb) in path.into_iter().enumerate() {
			let current = index + 1 == last;
			let id = crumb.id.clone();
			let (into, name) = (crumb.id.clone(), crumb.name.clone());
			crumbs = crumbs.child(div().flex_none().text_color(p.ink_2).child("›")).child(
				div()
					.id(("drive-crumb", index))
					.role(Role::Button)
					.aria_label(SharedString::from(crumb.name.clone()))
					.min_w_0()
					.truncate()
					.cursor_pointer()
					.when(!current, |crumb| crumb.text_color(p.ink_2))
					.rounded(px(4.))
					.child(SharedString::from(crumb.name))
					.on_click(cx.listener(move |drive, _, _, cx| {
						if !current {
							drive.go(Place::Folder(id.clone()), cx);
						}
					}))
					.when(!current, |crumb| {
						crumb.drag_over::<Dragged>(move |style, _, _, _| style.bg(lit)).on_drop(cx.listener(
							move |drive, dragged: &Dragged, _, cx| {
								drive.drop_on(dragged, Some(into.clone()), name.clone(), cx);
							},
						))
					}),
			);
		}
		crumbs
	}

	fn header(&self, theme: &Theme, cx: &mut Context<Self>) -> impl IntoElement {
		let p = &theme.palette;
		let order = self.order;
		let cell = |column: Column| {
			let on = order.column == column;
			let arrow = if !on {
				""
			} else if order.descending {
				" ↓"
			} else {
				" ↑"
			};
			div()
				.id(SharedString::from(format!("drive-sort-{}", column.title().to_lowercase())))
				.role(Role::Button)
				.aria_label(SharedString::from(format!("Sort by {}", column.title())))
				.aria_selected(on)
				.cursor_pointer()
				.truncate()
				.when(on, |cell| cell.text_color(p.ink).font_weight(FontWeight::MEDIUM))
				.child(SharedString::from(format!("{}{arrow}", column.title())))
				.on_click(cx.listener(move |drive, _, _, cx| drive.sort_by(column, cx)))
		};
		div()
			.mx(px(12.))
			.px(px(8.))
			.h(px(26.))
			.flex()
			.items_center()
			.gap(px(8.))
			.border_b_1()
			.border_color(p.hair)
			.text_size(px(12.))
			.text_color(p.ink_2)
			.child(div().flex_1().min_w_0().child(cell(Column::Name)))
			.child(div().w(px(OWNER_WIDTH)).flex_none().child(cell(Column::Owner)))
			.child(div().w(px(MODIFIED_WIDTH)).flex_none().child(cell(Column::Modified)))
			.child(div().w(px(SIZE_WIDTH)).flex_none().flex().justify_end().child(cell(Column::Size)))
	}

	fn rows(&mut self, range: Range<usize>, window: &mut Window, cx: &mut Context<Self>) -> Vec<AnyElement> {
		let theme = theme(window, cx);
		let p = &theme.palette;
		let (zone, now) = (self.zone, now_ms());
		let Some(listed) = self.current(cx) else { return Vec::new() };
		let downloading = self.download.as_ref().map(|download| download.item.id.clone());
		let renaming = self.renaming.as_ref().map(|renaming| (renaming.id.clone(), renaming.field.clone()));
		let pending: HashSet<&str> =
			self.edits.iter().filter(|edit| edit.confirmed_at.is_none()).map(|edit| edit.id.as_str()).collect();
		let uploading: HashSet<String> = cx
			.try_global::<DriveUploads>()
			.map(|uploads| {
				uploads
					.snapshot
					.transfers
					.iter()
					.filter(|shown| shown.status == Status::Waiting)
					.filter_map(|shown| shown.parent_id.clone())
					.collect()
			})
			.unwrap_or_default();
		let lit = p.row_open;
		range
			.filter_map(|row| {
				let item = &listed.items[*listed.rows.get(row)? as usize];
				let chosen = self.chosen_row == Some(row);
				let cached = self.cached.contains(&item.id);
				let mark = div()
					.size(px(14.))
					.flex_none()
					.rounded(px(3.))
					.when(item.is_folder(), |mark| mark.bg(p.kite_a))
					.when(!item.is_folder(), |mark| mark.border_1().border_color(p.hair_strong));
				let size = if item.is_folder() { "—".to_string() } else { drive::size_text(item.size) };
				let field = renaming.as_ref().filter(|(id, _)| *id == item.id).map(|(_, field)| field.clone());
				let note = if downloading.as_deref() == Some(item.id.as_str()) {
					Some("Downloading…")
				} else if pending.contains(item.id.as_str()) {
					Some("Saving…")
				} else if item.is_folder() && uploading.contains(&item.id) {
					Some("Uploading into it…")
				} else if item.trashed_at.is_some() && !matches!(self.place, Place::View(View::Trash)) {
					Some("In Trash")
				} else if item.shared && item.role == "owner" {
					Some("Shared")
				} else {
					None
				};
				Some(
					div()
						.id(("drive-row", row))
						.role(Role::ListItem)
						.aria_label(spoken(item, zone, now))
						.aria_position_in_set(row + 1)
						.aria_size_of_set(listed.rows.len())
						.aria_selected(chosen)
						.h(px(ROW_HEIGHT))
						.px(px(8.))
						.flex()
						.items_center()
						.gap(px(8.))
						.rounded(px(theme.metrics.r_ctl))
						.text_size(px(13.))
						.text_color(p.ink)
						.cursor_pointer()
						.when(chosen, |row| row.bg(p.row_open))
						.when(!chosen, |row| row.hover(|row| row.bg(p.row_hover)))
						.child(
							div()
								.flex_1()
								.min_w_0()
								.flex()
								.items_center()
								.gap(px(8.))
								.child(mark)
								.child(match field {
									Some(field) => div().flex_1().min_w_0().child(field).into_any_element(),
									None => div()
										.min_w_0()
										.truncate()
										.child(SharedString::from(item.name.clone()))
										.into_any_element(),
								})
								.when(cached, |name| {
									name.child(
										div()
											.flex_none()
											.size(px(5.))
											.rounded(px(3.))
											.bg(p.ink_2)
											.id(("drive-downloaded", row))
											.aria_label("Downloaded"),
									)
								})
								.when_some(note, |name, note| {
									name.child(div().flex_none().text_size(px(11.)).text_color(p.ink_2).child(note))
								}),
						)
						.child(
							div()
								.w(px(OWNER_WIDTH))
								.flex_none()
								.truncate()
								.text_color(p.ink_2)
								.child(SharedString::from(owner_text(item))),
						)
						.child(
							div()
								.w(px(MODIFIED_WIDTH))
								.flex_none()
								.truncate()
								.text_color(p.ink_2)
								.child(SharedString::from(modified_text(zone, item.updated_at, now))),
						)
						.child(
							div()
								.w(px(SIZE_WIDTH))
								.flex_none()
								.flex()
								.justify_end()
								.text_color(p.ink_2)
								.child(SharedString::from(size)),
						)
						.on_click(cx.listener(move |drive, event: &ClickEvent, window, cx| {
							drive.on_row_click(row, event, window, cx)
						}))
						.when(movable(item) && renaming.is_none(), |row| {
							row.on_drag(Dragged { item: item.clone() }, |dragged: &Dragged, _, _, cx| {
								DragPreview::of(dragged, cx)
							})
						})
						.when(takes_drops(item), |row| {
							let (into, name) = (item.id.clone(), item.name.clone());
							let (into_paths, name_paths) = (into.clone(), name.clone());
							row.drag_over::<Dragged>(move |style, _, _, _| style.bg(lit))
								.drag_over::<ExternalPaths>(move |style, _, _, _| style.bg(lit))
								.on_drop(cx.listener(move |drive, dragged: &Dragged, _, cx| {
									drive.drop_on(dragged, Some(into.clone()), name.clone(), cx);
								}))
								.on_drop(cx.listener(move |drive, paths: &ExternalPaths, _, cx| {
									drive.drop_paths(
										paths,
										Some(Some(into_paths.clone())),
										Some(name_paths.clone()),
										cx,
									);
								}))
						})
						.into_any_element(),
				)
			})
			.collect()
	}

	fn list(&self, theme: &Theme, cx: &mut Context<Self>) -> AnyElement {
		let Some(listed) = self.current(cx) else {
			return div().flex_1().into_any_element();
		};
		if listed.rows.is_empty() {
			let (title, body) = if listed.search.is_some() {
				("No matches", "Drive looks in names; the server is asked too once you stop typing.")
			} else if !listed.found {
				("Reading Drive", "This list comes from the server and stays on this Mac for next time.")
			} else {
				match &listed.place {
					Place::View(View::Trash) => {
						("Trash is empty", "Items you move to the Trash wait here for a while.")
					}
					Place::View(View::Shared) => ("Nothing shared with you", "Files people share with you show here."),
					Place::View(View::Recent) => ("Nothing recent", "Files you open or change show here."),
					Place::Folder(_) if self.new_items_go(cx).is_some() => {
						("This folder is empty", "Drop files here from Finder, or press ⇧⌘U to upload.")
					}
					Place::Folder(_) => ("This folder is empty", "Files added to it show here."),
					_ => ("Nothing here yet", "Drop files here from Finder, or press ⇧⌘U to upload."),
				}
			};
			return self
				.drop_area("drive-drop-empty", theme, cx)
				.child(kit::empty_state(theme, "drive-empty", title, body))
				.into_any_element();
		}
		self.drop_area("drive-drop", theme, cx)
			.child(
				uniform_list(
					"drive-items",
					listed.rows.len(),
					cx.processor(|this: &mut DriveView, range: Range<usize>, window, cx| this.rows(range, window, cx)),
				)
				.track_scroll(&self.scroll)
				.size_full()
				.px(px(12.)),
			)
			.into_any_element()
	}

	/// The list's area, where files from Finder are dropped (into the place on screen).
	fn drop_area(&self, id: &'static str, theme: &Theme, cx: &mut Context<Self>) -> gpui::Stateful<gpui::Div> {
		let lit = theme.palette.row_hover;
		div()
			.id(id)
			.flex_1()
			.min_h_0()
			.flex()
			.flex_col()
			.drag_over::<ExternalPaths>(move |style, _, _, _| style.bg(lit))
			.on_drop(cx.listener(|drive, paths: &ExternalPaths, _, cx| drive.drop_paths(paths, None, None, cx)))
	}

	fn status(&self, theme: &Theme) -> impl IntoElement {
		let p = &theme.palette;
		let mut words = Vec::new();
		if let Some(listed) = &self.listed {
			let count = listed.rows.len();
			words.push(match count {
				1 => "1 item".to_string(),
				_ => format!("{count} items"),
			});
			if listed.found && !listed.complete && listed.search.is_none() {
				words.push("more are being read".into());
			}
		}
		if let Some(download) = &self.download {
			let received = download.progress.received.load(Ordering::Relaxed) as i64;
			let percent = (download.item.size > 0).then(|| (received * 100 / download.item.size).min(100));
			words.push(match percent {
				Some(percent) => format!("downloading {} ({percent}%)", download.item.name),
				None => format!("downloading {}", download.item.name),
			});
		}
		if let Some(usage) = self.usage {
			words.push(match usage.limit {
				Some(limit) => format!("{} of {} used", drive::size_text(usage.used), drive::size_text(limit)),
				None => format!("{} used", drive::size_text(usage.used)),
			});
		}
		div()
			.px(px(20.))
			.py(px(8.))
			.flex()
			.flex_col()
			.gap(px(2.))
			.text_size(px(12.))
			.text_color(p.ink_2)
			.when_some(self.problem.clone(), |status, problem| {
				let problem = SharedString::from(problem);
				status.child(
					div()
						.id("drive-problem")
						.role(Role::Alert)
						.aria_label(problem.clone())
						.text_color(p.warn)
						.child(problem),
				)
			})
			.when_some(self.notice.clone(), |status, notice| {
				let notice = SharedString::from(notice);
				status.child(div().id("drive-notice").role(Role::Status).aria_label(notice.clone()).child(notice))
			})
			.child({
				let words = SharedString::from(words.join(" · "));
				div().id("drive-status").role(Role::Status).aria_label(words.clone()).truncate().child(words)
			})
	}

	/// The right sheet: the chosen item's details, else the place's.
	fn side(&self, theme: &Theme, cx: &mut Context<Self>) -> impl IntoElement {
		let p = &theme.palette;
		let sheet = kit::sheet(theme, Depth::Near)
			.id("drive-side")
			.role(Role::Region)
			.aria_label("Details")
			.w(px(300.))
			.h_full()
			.flex_none()
			.flex()
			.flex_col()
			.text_color(p.ink);
		let Some(item) = self.chosen_item(cx) else {
			return sheet.child(div().h(px(220.)).child(kit::empty_state(
				theme,
				"drive-no-choice",
				"Nothing chosen",
				"Choose a file to see its details. Space shows it with Quick Look.",
			)));
		};
		let (zone, now) = (self.zone, now_ms());
		let line = |label: &'static str, value: String| {
			div()
				.flex()
				.gap(px(8.))
				.text_size(px(13.))
				.child(div().w(px(76.)).flex_none().text_color(p.ink_2).child(label))
				.child(div().min_w_0().child(SharedString::from(value)))
		};
		let file = !item.is_folder();
		let cached = self.cached.contains(&item.id);
		let mut card = div()
			.id("drive-details")
			.role(Role::Group)
			.aria_label(spoken(&item, zone, now))
			.px(px(18.))
			.pt(px(16.))
			.pb(px(18.))
			.flex()
			.flex_col()
			.gap(px(6.))
			.child(div().text_size(px(17.)).font_weight(FontWeight::BOLD).child(SharedString::from(item.name.clone())))
			.child(line("Kind", kind_text(&item)));
		if file {
			card = card.child(line("Size", drive::size_text(item.size)));
		}
		card = card
			.child(line("Owner", owner_text(&item)))
			.child(line("Modified", modified_text(zone, item.updated_at, now)))
			.child(line(
				"Access",
				match item.role.as_str() {
					"owner" if item.shared => "Yours, shared".into(),
					"owner" => "Yours".into(),
					"edit" => "Can edit".into(),
					_ => "Can view".into(),
				},
			));
		if let Some(trashed) = item.trashed_at {
			card = card.child(line("In Trash", modified_text(zone, trashed, now)));
		}
		if file && cached {
			card = card.child(line("On this Mac", "Downloaded".into()));
		}
		let mut buttons = div().pt(px(12.)).flex().flex_wrap().gap(px(8.));
		if file {
			buttons = buttons
				.child(
					kit::glass_button(theme, "drive-quick-look", "Quick Look", ButtonKind::Plain)
						.on_click(cx.listener(|drive, _, window, cx| drive.quick_look(window, cx))),
				)
				.child(
					kit::glass_button(theme, "drive-open", "Open", ButtonKind::Plain)
						.on_click(cx.listener(|drive, _, window, cx| drive.open_chosen(window, cx))),
				)
				.child(
					kit::glass_button(theme, "drive-download-to", "Download To…", ButtonKind::Plain)
						.on_click(cx.listener(|drive, _, window, cx| drive.download_to(window, cx))),
				)
				.when(cached, |buttons| {
					buttons.child(
						kit::glass_button(theme, "drive-reveal", "Show in Finder", ButtonKind::Plain)
							.on_click(cx.listener(|drive, _, window, cx| drive.show_in_finder(window, cx))),
					)
				});
		} else if item.trashed_at.is_none() {
			buttons = buttons.child(
				kit::glass_button(theme, "drive-open", "Open", ButtonKind::Plain)
					.on_click(cx.listener(|drive, _, window, cx| drive.open_chosen(window, cx))),
			);
		}
		buttons = buttons.child(
			kit::glass_button(theme, "drive-browser", "Open in Browser", ButtonKind::Plain)
				.on_click(cx.listener(|drive, _, window, cx| drive.open_in_browser(window, cx))),
		);
		// Changes, as the web allows them for this item; none while this sign-in only reads.
		let allowed = if item.id.starts_with("new:") || self.upload_refusal().is_some() {
			Allowed::default()
		} else {
			Allowed::of(&item)
		};
		let action =
			|id: &'static str, label: &'static str, run: fn(&mut DriveView, &mut Window, &mut Context<DriveView>)| {
				kit::glass_button(theme, id, label, ButtonKind::Plain)
					.on_click(cx.listener(move |drive, _, window, cx| run(drive, window, cx)))
			};
		let mut changes = div().w_full().pt(px(4.)).flex().flex_wrap().gap(px(8.));
		if allowed.rename {
			changes = changes.child(action("drive-rename", "Rename", DriveView::rename));
		}
		if allowed.move_it {
			changes = changes.child(action("drive-move-to", "Move To…", DriveView::move_to));
		}
		if allowed.share {
			changes = changes.child(action("drive-share-button", "Share…", DriveView::share));
		}
		if allowed.links {
			changes = changes.child(action("drive-copy-link", "Copy Link", DriveView::copy_link));
		}
		if allowed.trash {
			changes = changes.child(action("drive-trash", "Move to Trash", DriveView::move_to_trash));
		}
		if allowed.restore {
			changes = changes.child(action("drive-restore", "Restore", DriveView::restore));
		}
		if allowed.delete_forever {
			changes = changes.child(action("drive-delete", "Delete Immediately…", DriveView::delete_forever));
		}
		buttons = buttons.child(changes);
		sheet.child(div().id("drive-side-body").flex_1().min_h_0().overflow_y_scroll().child(card.child(buttons)))
	}
}

impl DriveView {
	/// The toolbar's uploads button: a ring of what is left to send, with how many files; None without uploads.
	fn transfers_button(&self, theme: &Theme, cx: &mut Context<Self>) -> Option<gpui::Stateful<gpui::Div>> {
		let p = &theme.palette;
		let uploads = cx.try_global::<DriveUploads>()?;
		if uploads.snapshot.transfers.is_empty() {
			return None;
		}
		let live = drive_uploads::uploader(cx).and_then(|uploader| uploader.sending());
		let (count, total, mut sent) = uploads.snapshot.remaining();
		if let Some((id, now)) = live
			&& let Some(shown) = uploads.snapshot.transfers.iter().find(|shown| shown.id == id)
		{
			sent = sent - shown.sent.min(sent) + now.min(shown.size.max(0) as u64);
		}
		let failed = uploads.snapshot.transfers.iter().filter(|shown| shown.status == Status::Failed).count();
		let fraction = if total > 0 {
			sent as f32 / total as f32
		} else if count == 0 {
			1.
		} else {
			0.
		};
		let label = match (count, failed) {
			(0, 0) => "Uploads done".to_string(),
			(0, failed) => format!("Uploads: {failed} did not upload"),
			(count, _) => format!("Uploads: {count} left, {}%", (fraction * 100.) as u32),
		};
		let words = match (count, failed) {
			(0, 0) => "Done".to_string(),
			(0, failed) => format!("{failed} failed"),
			(count, _) => count.to_string(),
		};
		Some(
			div()
				.id("drive-transfers-button")
				.role(Role::Button)
				.aria_label(SharedString::from(label))
				.aria_expanded(self.transfers_open)
				.flex_none()
				.h(px(theme.metrics.control))
				.px(px(10.))
				.flex()
				.items_center()
				.gap(px(6.))
				.rounded(px(theme.metrics.r_ctl))
				.bg(p.chip)
				.hover(|button| button.bg(p.chip_hover))
				.cursor_pointer()
				.text_size(px(12.))
				.text_color(if failed > 0 { p.warn } else { p.ink })
				.child(ring(fraction, p.hair_strong.into(), p.kite_a.into()))
				.child(SharedString::from(words))
				.on_click(cx.listener(|drive, _, window, cx| drive.toggle_transfers(window, cx))),
		)
	}

	/// The list of uploads, under the toolbar's button.
	fn transfers(&self, theme: &Theme, cx: &mut Context<Self>) -> Option<AnyElement> {
		if !self.transfers_open {
			return None;
		}
		let p = &theme.palette;
		let uploads = cx.try_global::<DriveUploads>()?;
		let live = drive_uploads::uploader(cx).and_then(|uploader| uploader.sending());
		let offline = uploads.snapshot.waiting_for_network;
		let finished = uploads.snapshot.transfers.iter().any(|shown| shown.status.finished());
		let mut list = div()
			.id("drive-transfers-list")
			.role(Role::List)
			.aria_label("Transfers")
			.flex()
			.flex_col()
			.gap(px(2.))
			.max_h(px(320.))
			.overflow_y_scroll();
		if uploads.snapshot.transfers.is_empty() {
			list = list.child(div().p(px(8.)).text_color(p.ink_2).child("No uploads."));
		}
		// The newest first, as many as are worth reading.
		for shown in uploads.snapshot.transfers.iter().rev().take(TRANSFERS_SHOWN) {
			let sent = match live {
				Some((id, now)) if id == shown.id => now.min(shown.size.max(0) as u64),
				_ => shown.sent,
			};
			let row = transfer_row(theme, shown, sent, offline);
			list = list.child(row);
		}
		if uploads.snapshot.transfers.len() > TRANSFERS_SHOWN {
			let more = uploads.snapshot.transfers.len() - TRANSFERS_SHOWN;
			list = list.child(
				div()
					.p(px(6.))
					.text_size(px(12.))
					.text_color(p.ink_2)
					.child(SharedString::from(format!("and {more} more"))),
			);
		}
		Some(
			div()
				.absolute()
				.top(px(56.))
				.right(px(16.))
				.child(
					kit::sheet(theme, Depth::Float)
						.id("drive-transfers")
						.role(Role::Dialog)
						.aria_label("Uploads")
						.occlude()
						.w(px(360.))
						.p(px(10.))
						.flex()
						.flex_col()
						.gap(px(6.))
						.text_color(p.ink)
						.child(
							div()
								.flex()
								.items_center()
								.child(div().flex_1().text_size(px(13.)).font_weight(FontWeight::BOLD).child("Uploads"))
								.when(finished, |head| {
									head.child(
										kit::glass_button(
											theme,
											"drive-transfers-clear",
											"Clear Finished",
											ButtonKind::Plain,
										)
										.on_click(|_, _, cx| {
											if let Some(uploader) = drive_uploads::uploader(cx) {
												uploader.clear_finished();
											}
										}),
									)
								}),
						)
						.when(offline, |sheet| {
							sheet.child(
								div()
									.text_size(px(12.))
									.text_color(p.ink_2)
									.child("Kite cannot be reached; uploads go on once it can."),
							)
						})
						.child(list),
				)
				.into_any_element(),
		)
	}

	/// What was just done, at the bottom, with Undo when it can be taken back.
	fn toast(&self, theme: &Theme, cx: &mut Context<Self>) -> Option<AnyElement> {
		let p = &theme.palette;
		let toast = self.toast.as_ref()?;
		let undo = toast.undo;
		Some(
			div()
				.absolute()
				.bottom(px(16.))
				.left_0()
				.right_0()
				.flex()
				.justify_center()
				.child(
					div()
						.id("drive-toast")
						.role(Role::Status)
						.aria_label(toast.text.clone())
						.max_w(px(560.))
						.px(px(14.))
						.py(px(8.))
						.rounded(px(theme.metrics.r_ctl))
						.bg(p.glass_toast)
						.text_color(p.on_dark)
						.text_size(px(13.))
						.flex()
						.items_center()
						.gap(px(12.))
						.occlude()
						.child(div().min_w_0().child(toast.text.clone()))
						.when_some(undo, |row, serial| {
							row.child(
								div()
									.id("drive-toast-action")
									.role(Role::Button)
									.aria_label("Undo")
									.cursor_pointer()
									.font_weight(FontWeight::SEMIBOLD)
									.text_color(p.on_dark)
									.child("Undo")
									.on_click(cx.listener(move |drive, _, _, cx| drive.undo_toast(serial, cx))),
							)
						}),
				)
				.into_any_element(),
		)
	}

	/// A sheet over Drive (Move to…, Share…, the question before deleting for good), over a scrim.
	fn dialog(&self, theme: &Theme, cx: &mut Context<Self>) -> Option<AnyElement> {
		let p = &theme.palette;
		let scrim = || {
			div().id("drive-scrim").absolute().inset_0().flex().justify_center().items_center().bg(p.scrim).occlude()
		};
		let sheet = match self.dialog.as_ref()? {
			Dialog::Move { picker, .. } => picker.clone().into_any_element(),
			Dialog::Share { sheet, .. } => sheet.clone().into_any_element(),
			Dialog::Delete(item) => {
				let heading = SharedString::from(format!("Delete {} for good?", item.name));
				kit::sheet(theme, Depth::Float)
					.id("drive-delete-question")
					.role(Role::Dialog)
					.aria_label(heading.clone())
					.w(px(360.))
					.p(px(18.))
					.flex()
					.flex_col()
					.gap(px(10.))
					.text_color(p.ink)
					.child(div().text_size(px(15.)).font_weight(FontWeight::BOLD).child(heading))
					.child(
						div()
							.text_size(px(13.))
							.text_color(p.ink_2)
							.child("It cannot be restored afterwards, here or on the web."),
					)
					.child(
						div()
							.flex()
							.justify_end()
							.gap(px(8.))
							.child(
								kit::glass_button(theme, "drive-delete-cancel", "Cancel", ButtonKind::Plain).on_click(
									cx.listener(|drive, _, window, cx| drive.answer_delete(false, window, cx)),
								),
							)
							.child(
								kit::glass_button(theme, "drive-delete-confirm", "Delete", ButtonKind::Primary)
									.on_click(
										cx.listener(|drive, _, window, cx| drive.answer_delete(true, window, cx)),
									),
							),
					)
					.into_any_element()
			}
		};
		Some(scrim().child(sheet).into_any_element())
	}
}

impl Focusable for DriveView {
	fn focus_handle(&self, _: &App) -> FocusHandle {
		self.focus.clone()
	}
}

impl Render for DriveView {
	fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
		let theme = theme(window, cx);
		self.renders += 1;
		self.publish_state(cx);
		if self.listed.as_ref().is_some_and(|listed| listed.place == self.place && listed.found)
			&& let Some(started) = self.opened_at.take()
		{
			let detail = self.detail("from=open", cx);
			self.frame_metrics.push((Metric::DriveOpen, started, detail));
		}
		let measured = std::mem::take(&mut self.frame_metrics);
		let log = self.log.clone();
		let title = match &self.place {
			Place::View(view) => view.title().to_string(),
			_ => self
				.listed
				.as_ref()
				.and_then(|listed| listed.path.last())
				.map_or_else(|| "Folder".to_string(), |crumb| crumb.name.clone()),
		};
		let main = kit::sheet(&theme, Depth::Near)
			.id("drive-list")
			.role(Role::Region)
			.aria_label(SharedString::from(format!("Drive, {title}")))
			.flex_1()
			.min_w_0()
			.h_full()
			.flex()
			.flex_col()
			.text_color(theme.palette.ink)
			.child(self.toolbar(&theme, cx))
			.child(self.header(&theme, cx))
			.child(self.list(&theme, cx))
			.child(self.status(&theme));
		div()
			.id("drive")
			.key_context(CONTEXT)
			.track_focus(&self.focus)
			.size_full()
			.flex()
			.gap(px(theme.metrics.gap))
			.relative()
			.child(main)
			.child(self.side(&theme, cx))
			.when_some(self.transfers(&theme, cx), |drive, list| drive.child(list))
			.when_some(self.toast(&theme, cx), |drive, toast| drive.child(toast))
			.when_some(self.dialog(&theme, cx), |drive, dialog| drive.child(dialog))
			// Painted last: the measurements waiting for this frame end as it is drawn.
			.when(!measured.is_empty(), |drive| {
				drive.child(
					canvas(
						|_, _, _| {},
						move |_, _, _, _| {
							for (metric, started, detail) in &measured {
								log.record(*metric, started.elapsed().as_secs_f64() * 1000.0, detail);
							}
						},
					)
					.absolute()
					.size_0(),
				)
			})
	}
}

#[cfg(test)]
mod tests {
	use super::*;

	#[test]
	fn modified_reads_like_finder() {
		let zone = Zone::system();
		let now = now_ms();
		assert!(modified_text(zone, now, now).starts_with("Today at "));
		assert!(modified_text(zone, now - 86_400_000, now).starts_with("Yesterday at "));
		assert!(!modified_text(zone, now - 400 * 86_400_000, now).contains(" at "));
	}

	#[test]
	fn a_folder_belongs_to_the_view_of_its_owner() {
		let folder = Place::Folder("f".into());
		assert_eq!(root_of(&folder, "owner", View::Recent), View::Mine);
		assert_eq!(root_of(&folder, "view", View::Mine), View::Shared);
		assert_eq!(root_of(&folder, "", View::Recent), View::Recent);
		assert_eq!(root_of(&Place::View(View::Trash), "owner", View::Mine), View::Trash);
	}

	#[test]
	fn files_that_run_code_go_to_finder() {
		let file = |name: &str, content_type: &str| Item {
			id: "f".into(),
			kind: drive::Kind::File,
			name: name.into(),
			name_folded: name.to_lowercase(),
			size: 1,
			content_type: content_type.into(),
			parent_id: None,
			owner_id: "u".into(),
			owner_name: "Ada".into(),
			role: "view".into(),
			shared: true,
			trashed_at: None,
			updated_at: 1,
		};
		assert!(opening(&file("Report.pdf", "application/pdf")).is_ok());
		for (name, content_type) in [
			("Run.terminal", ""),
			("Link.fileloc", ""),
			("Installer.pkg", ""),
			("Tool.zip", "application/zip"),
			("payload", "application/x-mach-binary"),
			// Names that become a risky one on disk (`download::safe_name`).
			("a:b.terminal", ""),
			("Run.terminal\u{200B}", ""),
			("Run.terminal\u{FEFF}", ""),
			("Setup.pkg\u{2060}", ""),
			("Setup.pkg\u{2063}", ""),
			("Run.terminal\u{180E}", ""),
			("Profile.mobileconfig", ""),
			("Do.shortcut", ""),
			("libx.dylib", ""),
		] {
			let notice = opening(&file(name, content_type)).expect_err(name);
			assert!(notice.starts_with(name) && notice.contains("Finder"), "{notice}");
		}
		// Quick Look, whose panel can open the file in its app, goes the same way; saving a copy does not.
		let risky = file("Run.terminal", "");
		assert!(matches!(showing(&risky, After::QuickLook(None)), (After::Reveal, Some(_))));
		assert!(matches!(showing(&risky, After::Open), (After::Reveal, Some(_))));
		assert!(matches!(showing(&risky, After::Reveal), (After::Reveal, None)));
		assert!(matches!(showing(&risky, After::SaveTo(PathBuf::new())), (After::SaveTo(_), None)));
		let safe = file("Report.pdf", "application/pdf");
		assert!(matches!(showing(&safe, After::QuickLook(None)), (After::QuickLook(None), None)));
	}

	#[test]
	fn ids_go_into_paths_escaped() {
		assert_eq!(url_component("drv_1-a"), "drv_1-a");
		assert_eq!(url_component("a/b c"), "a%2Fb%20c");
	}
}
