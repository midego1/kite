//! Drive's uploads (PLAN.md 7.3, D2): files and folders from the Mac into Drive, resumable, on a thread of their own
//! per account, so they go on while Mail or the Agenda is on screen.
//!
//! - **What is uploaded.** [`plan`] turns what was dropped or chosen into rows of `drive_transfer` (migration 7): a
//!   file is one row, a folder one row of its own plus one for everything in it (hidden files, Finder's own files and
//!   links left out), with names made as a download's are ([`super::api::upload_name`]). Files on the Mac are only
//!   read, never changed. The rows go in the order added; a folder's row makes the folder before its files go into
//!   it (`drive_upload_folder` keeps what a batch made).
//! - **How.** `POST /api/drive/uploads` with the file's fingerprint (`mtime:size` in milliseconds, as the web's) opens
//!   the upload, or the one still open for the same file in the same folder ([`resume`]: the server finds it by the
//!   fingerprint, so a start sent twice never opens two). The parts then go two at a time, each read from the file as
//!   it is sent (the transport streams it, so memory stays the same whatever the size): through Kite (32 MiB parts) or,
//!   when the server says `direct`, straight to the store with a presigned URL (64 MiB) and then confirmed with its
//!   ETag. `POST …/complete` makes the file.
//! - **When something fails.** A part is the same when sent twice: one that failed or whose answer was lost is sent
//!   again (a few times, then the transfer waits and tries again later). A request that never left the Mac
//!   (offline) makes the transfer wait for the network ([`Snapshot::waiting_for_network`]), with no error shown. A
//!   refusal that will not change (over the quota, a folder that is gone, this sign-in only reads) fails the transfer
//!   with the server's words.
//! - **A lost answer to "complete".** The server ends the upload before it answers, so a second complete, or a part,
//!   gets a 404. Then, and whenever a transfer that has an upload id is started again (after a restart), the item is
//!   read first (`GET /api/drive/items/<id>`: the upload id is the item's id): a file of the same size there is the
//!   upload done, once; only when it is not there is a new upload opened. A folder made, or an empty file uploaded,
//!   whose answer was lost is looked for by name before it is made again.
//! - **Pause, resume, cancel.** Pausing stops the parts under way at their next read (what went whole stays on the
//!   server for three days); cancelling also ends the upload there (`DELETE`), which frees its reserved space.
//! - **A restart.** The rows are in the account's cache: the next start picks up every transfer not finished, paused
//!   ones stay paused.
//!
//! - **Mail attachments** (S1, Save to Drive): a row of [`TransferKind::Attachment`] ([`super::save::plan`]) is copied
//!   by the server (`POST /api/drive/attachments/<id>/save`), nothing goes from the Mac. The row names the file it
//!   asks for (`item_id`, chosen when it is added), so the request is sent again as it is after a lost answer or a
//!   timeout: the server answers the file it made, or that it is still copying it, and never makes a second one. It
//!   waits, fails and is tried again like an upload, in the same list.
//!
//! The view adds and steers transfers with [`Uploader`] and reads [`Uploader::snapshot`] when told it changed.

use std::collections::{HashMap, HashSet, VecDeque};
use std::fs::File;
use std::io::{Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU8, AtomicU64, Ordering};
use std::sync::mpsc::{Receiver, RecvTimeoutError, Sender, channel};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use rusqlite::{Connection, OptionalExtension, params};
use serde_json::{Value, json};

use super::api::{ApiError, DriveApi, judge, upload_name};
use super::save as saving;
use super::{Item, Kind};
use crate::http::{HttpError, Method, Request};
use crate::store::Store;

/// Parts sent at the same time.
pub const PARALLEL: usize = 2;
/// How long the server keeps an upload open (`DRIVE_UPLOAD_RESUME_MS`).
pub const RESUME_WINDOW_MS: i64 = 3 * 24 * 60 * 60 * 1000;
/// Tries of one part in one run before the transfer waits.
const PART_TRIES: usize = 3;
/// The most files and folders one drop adds.
pub const MAX_BATCH: usize = 10_000;
/// Finished transfers are listed this long after they ended.
const KEEP_FINISHED_MS: i64 = 24 * 60 * 60 * 1000;

/// Where a transfer is.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Status {
	/// To be sent, now or once the network is back.
	Waiting,
	Paused,
	Done,
	Failed,
	Cancelled,
}

impl Status {
	fn key(self) -> &'static str {
		match self {
			Status::Waiting => "waiting",
			Status::Paused => "paused",
			Status::Done => "done",
			Status::Failed => "failed",
			Status::Cancelled => "cancelled",
		}
	}

	fn parse(key: &str) -> Status {
		match key {
			"paused" => Status::Paused,
			"done" => Status::Done,
			"failed" => Status::Failed,
			"cancelled" => Status::Cancelled,
			_ => Status::Waiting,
		}
	}

	/// It ended (well or not) and is only listed.
	pub fn finished(self) -> bool {
		matches!(self, Status::Done | Status::Failed | Status::Cancelled)
	}
}

/// What a transfer brings into Drive.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum TransferKind {
	/// A file of the Mac, uploaded in parts.
	File,
	/// A folder of the Mac, made in Drive before what is in it.
	Folder,
	/// A mail attachment the server copies into Drive: `source` holds the attachment's id, `fingerprint` whether its
	/// risk warning was accepted, `item_id` the id its file gets and `risk` the server's warning ([`super::save`]).
	Attachment,
}

impl TransferKind {
	fn key(self) -> &'static str {
		match self {
			TransferKind::File => "file",
			TransferKind::Folder => "folder",
			TransferKind::Attachment => "attachment",
		}
	}

	fn parse(key: &str) -> TransferKind {
		match key {
			"folder" => TransferKind::Folder,
			"attachment" => TransferKind::Attachment,
			_ => TransferKind::File,
		}
	}
}

/// One row of `drive_transfer`.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Transfer {
	pub id: i64,
	pub batch: String,
	pub kind: TransferKind,
	pub source: PathBuf,
	/// Its folder within the batch (`a/b`), empty at the top.
	pub folder: String,
	/// Where the batch goes; None for the top of My Drive.
	pub parent_id: Option<String>,
	pub name: String,
	pub size: i64,
	pub fingerprint: String,
	pub content_type: String,
	pub upload_id: Option<String>,
	pub mode: Option<String>,
	pub part_size: i64,
	pub parts: i64,
	pub done_parts: Vec<i64>,
	/// When its upload (or its folder) was asked for (Unix ms): what a lost answer is looked for after.
	pub started_at: Option<i64>,
	pub status: Status,
	pub error: Option<String>,
	/// The item it became; for an attachment, the id its save asks for, chosen when it is added.
	pub item_id: Option<String>,
	/// An attachment the server refused as risky: its assessment ([`saving::Risk::to_text`]).
	pub risk: Option<String>,
	pub created_at: i64,
	pub updated_at: i64,
}

impl Transfer {
	/// Its path within the batch, for a folder the path its files name as theirs.
	pub fn path(&self) -> String {
		if self.folder.is_empty() { self.name.clone() } else { format!("{}/{}", self.folder, self.name) }
	}

	fn part_length(&self, number: i64) -> u64 {
		let start = (number - 1) * self.part_size;
		(self.size - start).clamp(0, self.part_size) as u64
	}

	fn bytes_done(&self) -> u64 {
		self.done_parts.iter().map(|&number| self.part_length(number)).sum()
	}
}

// MARK: The table

const COLUMNS: &str = "id, batch, kind, source, folder, parent_id, name, size, fingerprint, content_type, upload_id, mode, \
	part_size, parts, done_parts, started_at, status, error, item_id, created_at, updated_at, risk";

fn row_of(row: &rusqlite::Row<'_>) -> rusqlite::Result<Transfer> {
	let kind: String = row.get(2)?;
	let done: String = row.get(14)?;
	Ok(Transfer {
		id: row.get(0)?,
		batch: row.get(1)?,
		kind: TransferKind::parse(&kind),
		source: PathBuf::from(row.get::<_, String>(3)?),
		folder: row.get(4)?,
		parent_id: row.get(5)?,
		name: row.get(6)?,
		size: row.get(7)?,
		fingerprint: row.get(8)?,
		content_type: row.get(9)?,
		upload_id: row.get(10)?,
		mode: row.get(11)?,
		part_size: row.get(12)?,
		parts: row.get(13)?,
		done_parts: serde_json::from_str(&done).unwrap_or_default(),
		started_at: row.get(15)?,
		status: Status::parse(&row.get::<_, String>(16)?),
		error: row.get(17)?,
		item_id: row.get(18)?,
		created_at: row.get(19)?,
		updated_at: row.get(20)?,
		risk: row.get(21)?,
	})
}

/// Every transfer listed, in the order added.
pub fn transfers(db: &Connection) -> rusqlite::Result<Vec<Transfer>> {
	let mut statement = db.prepare_cached(&format!("SELECT {COLUMNS} FROM drive_transfer ORDER BY id"))?;
	statement.query_map([], row_of)?.collect()
}

fn transfer(db: &Connection, id: i64) -> rusqlite::Result<Option<Transfer>> {
	db.query_row(&format!("SELECT {COLUMNS} FROM drive_transfer WHERE id = ?1"), params![id], row_of).optional()
}

/// Adds rows (their `id` is given here), in one transaction.
pub fn add(db: &Connection, rows: &[Transfer]) -> rusqlite::Result<Vec<i64>> {
	let transaction = db.unchecked_transaction()?;
	let mut ids = Vec::with_capacity(rows.len());
	for row in rows {
		transaction.execute(
			"INSERT INTO drive_transfer (batch, kind, source, folder, parent_id, name, size, fingerprint, content_type,
			   status, item_id, created_at, updated_at)
			 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?12, ?11, ?11)",
			params![
				row.batch,
				row.kind.key(),
				row.source.to_string_lossy(),
				row.folder,
				row.parent_id,
				row.name,
				row.size,
				row.fingerprint,
				row.content_type,
				row.status.key(),
				row.created_at,
				row.item_id,
			],
		)?;
		ids.push(transaction.last_insert_rowid());
	}
	transaction.commit()?;
	Ok(ids)
}

fn save(db: &Connection, row: &Transfer) -> rusqlite::Result<()> {
	db.execute(
		"UPDATE drive_transfer SET upload_id = ?2, mode = ?3, part_size = ?4, parts = ?5, done_parts = ?6, started_at = ?7,
		   status = ?8, error = ?9, item_id = ?10, updated_at = ?11, risk = ?12 WHERE id = ?1",
		params![
			row.id,
			row.upload_id,
			row.mode,
			row.part_size,
			row.parts,
			serde_json::to_string(&row.done_parts).unwrap_or_else(|_| "[]".into()),
			row.started_at,
			row.status.key(),
			row.error,
			row.item_id,
			row.updated_at,
			row.risk,
		],
	)?;
	Ok(())
}

fn folder_made(db: &Connection, batch: &str, path: &str) -> rusqlite::Result<Option<String>> {
	db.query_row(
		"SELECT folder_id FROM drive_upload_folder WHERE batch = ?1 AND path = ?2",
		params![batch, path],
		|row| row.get(0),
	)
	.optional()
}

fn note_folder(db: &Connection, batch: &str, path: &str, id: &str) -> rusqlite::Result<()> {
	db.execute(
		"INSERT INTO drive_upload_folder (batch, path, folder_id) VALUES (?1, ?2, ?3)
		 ON CONFLICT(batch, path) DO UPDATE SET folder_id = excluded.folder_id",
		params![batch, path, id],
	)?;
	Ok(())
}

/// Forgets finished transfers (all of them, or those that ended before `before`), and the folders of batches with
/// nothing left.
pub fn clear_finished(db: &Connection, before: Option<i64>) -> rusqlite::Result<()> {
	db.execute(
		"DELETE FROM drive_transfer WHERE status IN ('done', 'failed', 'cancelled') AND updated_at < ?1",
		params![before.unwrap_or(i64::MAX)],
	)?;
	db.execute("DELETE FROM drive_upload_folder WHERE batch NOT IN (SELECT batch FROM drive_transfer)", [])?;
	Ok(())
}

/// Failed and cancelled transfers that ended before `before` (None: all) and may still hold an upload open on the
/// server (its reserved space and one of the owner's 20 upload slots, for three days): what clearing them ends.
fn left_open(db: &Connection, before: Option<i64>) -> rusqlite::Result<Vec<Transfer>> {
	let mut statement = db.prepare_cached(&format!(
		"SELECT {COLUMNS} FROM drive_transfer
		 WHERE status IN ('failed', 'cancelled') AND upload_id IS NOT NULL AND updated_at < ?1 ORDER BY id"
	))?;
	statement.query_map(params![before.unwrap_or(i64::MAX)], row_of)?.collect()
}

/// The server let go of a transfer's upload: the row no longer names it.
fn forget_upload_id(db: &Connection, id: i64, upload: &str) -> rusqlite::Result<()> {
	db.execute(
		"UPDATE drive_transfer SET upload_id = NULL, mode = NULL, done_parts = '[]' WHERE id = ?1 AND upload_id = ?2",
		params![id, upload],
	)?;
	Ok(())
}

/// Forgets every transfer (Drive left this sign-in). Call it inside a transaction.
pub fn clear(db: &Connection) -> rusqlite::Result<()> {
	db.execute_batch("DELETE FROM drive_transfer; DELETE FROM drive_upload_folder;")
}

// MARK: Planning

/// A file's fingerprint: its modification time in Unix milliseconds and its size (`${lastModified}:${size}`).
pub fn fingerprint(meta: &std::fs::Metadata) -> String {
	let modified = meta
		.modified()
		.ok()
		.and_then(|at| at.duration_since(std::time::UNIX_EPOCH).ok())
		.map_or(0, |since| since.as_millis() as i64);
	format!("{modified}:{}", meta.len())
}

/// A file's type by its extension, as a browser would report it; octet-stream otherwise.
pub fn content_type(name: &str) -> &'static str {
	let extension = name.rsplit_once('.').map(|(_, extension)| extension.to_ascii_lowercase()).unwrap_or_default();
	match extension.as_str() {
		"pdf" => "application/pdf",
		"png" => "image/png",
		"jpg" | "jpeg" => "image/jpeg",
		"gif" => "image/gif",
		"webp" => "image/webp",
		"heic" => "image/heic",
		"svg" => "image/svg+xml",
		"txt" | "text" | "md" => "text/plain",
		"csv" => "text/csv",
		"html" | "htm" => "text/html",
		"json" => "application/json",
		"zip" => "application/zip",
		"mp3" => "audio/mpeg",
		"m4a" => "audio/mp4",
		"wav" => "audio/wav",
		"mp4" | "m4v" => "video/mp4",
		"mov" => "video/quicktime",
		"doc" => "application/msword",
		"docx" => "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
		"xls" => "application/vnd.ms-excel",
		"xlsx" => "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
		"ppt" => "application/vnd.ms-powerpoint",
		"pptx" => "application/vnd.openxmlformats-officedocument.presentationml.presentation",
		"key" => "application/vnd.apple.keynote",
		"pages" => "application/vnd.apple.pages",
		"numbers" => "application/vnd.apple.numbers",
		_ => "application/octet-stream",
	}
}

/// Whether a file or folder of the Mac is left out of an upload: hidden ones, Finder's own (`.DS_Store`, `._…`, the
/// custom icon file) and anything that is neither a file nor a folder (links are not followed).
fn left_out(name: &str, kind: &std::fs::FileType) -> bool {
	name.starts_with('.') || name == "Icon\r" || !(kind.is_file() || kind.is_dir())
}

/// Why what was dropped cannot be uploaded.
#[derive(Debug)]
pub enum PlanError {
	/// It could not be read.
	Unreadable(PathBuf, std::io::Error),
	/// More than [`MAX_BATCH`] files and folders.
	TooMany,
	/// Nothing to upload (only hidden files, say).
	Empty,
}

impl std::fmt::Display for PlanError {
	fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
		match self {
			PlanError::Unreadable(path, error) => {
				let name =
					path.file_name().map_or_else(|| path.display().to_string(), |name| name.to_string_lossy().into());
				write!(f, "{name} could not be read: {error}")
			}
			PlanError::TooMany => write!(f, "That is more than {MAX_BATCH} files and folders; upload fewer at once"),
			PlanError::Empty => write!(f, "There is nothing to upload there"),
		}
	}
}

/// The rows a drop or a choice of `paths` adds, into `parent` (None: the top of My Drive), as batch `batch`. A
/// folder comes before what is in it; the rest keeps the order given, a folder's contents sorted by name.
pub fn plan(paths: &[PathBuf], parent: Option<&str>, batch: &str, now: i64) -> Result<Vec<Transfer>, PlanError> {
	let mut rows = Vec::new();
	let blank = |kind, source: &Path, folder: &str, name: String, size: i64, fingerprint: String| Transfer {
		id: 0,
		batch: batch.to_string(),
		kind,
		source: source.to_path_buf(),
		folder: folder.to_string(),
		parent_id: parent.map(str::to_string),
		content_type: if kind == TransferKind::File { content_type(&name).to_string() } else { String::new() },
		name,
		size,
		fingerprint,
		upload_id: None,
		mode: None,
		part_size: 0,
		parts: 0,
		done_parts: Vec::new(),
		started_at: None,
		status: Status::Waiting,
		error: None,
		item_id: None,
		risk: None,
		created_at: now,
		updated_at: now,
	};
	// The batch's folder paths, so two folders whose names become the same safe name stay two folders.
	let mut folders = HashSet::new();
	// (source, its folder in the batch)
	let mut queue: VecDeque<(PathBuf, String)> = paths.iter().map(|path| (path.clone(), String::new())).collect();
	while let Some((path, folder)) = queue.pop_front() {
		let meta = std::fs::symlink_metadata(&path).map_err(|error| PlanError::Unreadable(path.clone(), error))?;
		let raw = path.file_name().map(|name| name.to_string_lossy().into_owned()).unwrap_or_default();
		// What was dropped itself is uploaded whatever its name; inside a folder, hidden files stay behind.
		if !folder.is_empty() && left_out(&raw, &meta.file_type()) {
			continue;
		}
		let name = upload_name(&raw);
		if meta.is_file() {
			rows.push(blank(TransferKind::File, &path, &folder, name, meta.len() as i64, fingerprint(&meta)));
		} else if meta.is_dir() {
			let mut unique = name.clone();
			let mut number = 2;
			while !folders.insert(format!("{folder}/{unique}").to_lowercase()) {
				unique = format!("{name} {number}");
				number += 1;
			}
			let row = blank(TransferKind::Folder, &path, &folder, unique, 0, String::new());
			let inside = row.path();
			rows.push(row);
			let mut entries: Vec<PathBuf> = std::fs::read_dir(&path)
				.map_err(|error| PlanError::Unreadable(path.clone(), error))?
				.filter_map(|entry| entry.ok().map(|entry| entry.path()))
				.collect();
			entries.sort();
			// Depth first, so a folder's files follow it.
			for entry in entries.into_iter().rev() {
				queue.push_front((entry, inside.clone()));
			}
		}
		if rows.len() > MAX_BATCH {
			return Err(PlanError::TooMany);
		}
	}
	if rows.is_empty() {
		return Err(PlanError::Empty);
	}
	Ok(rows)
}

// MARK: The engine

/// What the view shows of one transfer.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Shown {
	pub id: i64,
	pub batch: String,
	pub kind: TransferKind,
	pub name: String,
	pub size: i64,
	/// Bytes on the server so far.
	pub sent: u64,
	pub status: Status,
	/// It is being sent now.
	pub running: bool,
	pub error: Option<String>,
	pub item_id: Option<String>,
	pub parent_id: Option<String>,
	/// A failed attachment the server flags: why (shown before Save Anyway).
	pub risk: Option<saving::Risk>,
}

/// What the uploads are doing.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Snapshot {
	pub transfers: Vec<Shown>,
	/// A transfer waits because Kite could not be reached.
	pub waiting_for_network: bool,
}

impl Snapshot {
	/// The files still to go (waiting or paused, attachments too) and their bytes, and the bytes sent of those.
	pub fn remaining(&self) -> (usize, u64, u64) {
		let open = self.transfers.iter().filter(|shown| shown.kind != TransferKind::Folder && !shown.status.finished());
		open.fold((0, 0, 0), |(count, total, sent), shown| {
			(count + 1, total + shown.size.max(0) as u64, sent + shown.sent)
		})
	}
}

/// What the engine says to the app.
#[derive(Clone, Debug, PartialEq)]
pub enum Event {
	/// [`Uploader::snapshot`] changed.
	Changed,
	/// A file or folder is in Drive now, in `parent` (None: the top of My Drive).
	Uploaded { parent: Option<String>, item: Box<Item> },
}

/// How long the engine waits before trying again.
#[derive(Clone, Copy, Debug)]
pub struct Pacing {
	/// After a failure that may pass (the network, a 5xx); it doubles up to `most`.
	pub first: Duration,
	pub most: Duration,
	/// After a part failed, before it is sent again in the same run.
	pub part: Duration,
}

impl Default for Pacing {
	fn default() -> Pacing {
		Pacing { first: Duration::from_secs(5), most: Duration::from_secs(60), part: Duration::from_secs(1) }
	}
}

/// What the engine hears. The controls write the table themselves (so they answer at once, even while a part is
/// being sent) and tell the engine what it is to do about it.
enum Command {
	/// The table changed: show it.
	Changed,
	/// A transfer waits again (resumed, tried again): no later try is due for it.
	Waiting(i64),
	/// A transfer was cancelled before it ran again: end its upload on the server.
	Abort(Box<Transfer>),
	/// The network may be back: try what waits for it now.
	Wake,
	Stop,
}

const RUN: u8 = 0;
const PAUSE: u8 = 1;
const CANCEL: u8 = 2;
const STOP: u8 = 3;

struct Shared {
	snapshot: Mutex<Snapshot>,
	/// The transfer under way and its stop flag.
	current: Mutex<Option<(i64, Arc<AtomicU8>)>>,
	/// Bytes of the transfer under way on the server (its parts done) and in flight.
	sent: AtomicU64,
	notify: Box<dyn Fn(Event) + Send + Sync>,
}

/// Writes the snapshot from the table and tells the app. `offline` changes whether a transfer waits for the network
/// (None leaves it).
fn publish(shared: &Shared, db: &Connection, offline: Option<bool>) {
	let rows = transfers(db).unwrap_or_default();
	let current = shared.current.lock().unwrap().as_ref().map(|(id, _)| *id);
	{
		let mut snapshot = shared.snapshot.lock().unwrap();
		snapshot.transfers = rows
			.iter()
			.map(|row| Shown {
				id: row.id,
				batch: row.batch.clone(),
				kind: row.kind,
				name: row.name.clone(),
				size: row.size,
				sent: if row.status == Status::Done { row.size.max(0) as u64 } else { row.bytes_done() },
				status: row.status,
				running: current == Some(row.id),
				error: row.error.clone(),
				item_id: row.item_id.clone(),
				parent_id: row.parent_id.clone(),
				risk: saving::Risk::parse(row.risk.as_deref()),
			})
			.collect();
		if let Some(offline) = offline {
			snapshot.waiting_for_network = offline;
		}
		if !rows.iter().any(|row| row.status == Status::Waiting) {
			snapshot.waiting_for_network = false;
		}
	}
	(shared.notify)(Event::Changed);
}

/// An account's uploads: a thread that sends them one at a time, two parts at once.
pub struct Uploader {
	commands: Sender<Command>,
	shared: Arc<Shared>,
	/// The controls' own connection to the account's cache, closed (None) once stopped: a control used after that
	/// (another holder of the uploader, a task still under way at sign-out) writes nothing to the account's folder.
	db: Mutex<Option<Connection>>,
	thread: Mutex<Option<std::thread::JoinHandle<()>>>,
}

impl Uploader {
	/// Starts the account's uploads (picking up what a previous run left) on a thread of their own. `notify` is
	/// called on that thread.
	pub fn start(
		api: DriveApi,
		database: &Path,
		pacing: Pacing,
		notify: impl Fn(Event) + Send + Sync + 'static,
	) -> std::io::Result<Uploader> {
		let open = || Store::open(database, false).map_err(|error| std::io::Error::other(error.to_string()));
		let (store, controls) = (open()?, open()?);
		let (commands, receiver) = channel();
		let shared = Arc::new(Shared {
			snapshot: Mutex::new(Snapshot::default()),
			current: Mutex::new(None),
			sent: AtomicU64::new(0),
			notify: Box::new(notify),
		});
		let engine = Engine {
			api,
			db: store.conn,
			pacing,
			shared: shared.clone(),
			next_try: HashMap::new(),
			backoff: pacing.first,
			again: HashMap::new(),
		};
		let thread =
			std::thread::Builder::new().name("kite-drive-uploads".into()).spawn(move || engine.run(receiver))?;
		Ok(Uploader { commands, shared, db: Mutex::new(Some(controls.conn)), thread: Mutex::new(Some(thread)) })
	}

	/// Adds transfers ([`plan`]) and returns their ids once they are stored.
	pub fn add(&self, rows: Vec<Transfer>) -> Result<Vec<i64>, String> {
		let ids = {
			let db = self.db.lock().unwrap();
			let db = db.as_ref().ok_or_else(|| "Uploads stopped.".to_string())?;
			add(db, &rows).map_err(|error| error.to_string())?
		};
		self.refresh();
		let _ = self.commands.send(Command::Changed);
		Ok(ids)
	}

	/// Pauses a transfer: the one under way stops at its next read, another one is not started.
	pub fn pause(&self, id: i64) {
		if !self.halt(id, PAUSE) {
			self.set(id, &[Status::Waiting], Status::Paused);
			self.refresh();
		}
	}

	pub fn resume(&self, id: i64) {
		if self.set(id, &[Status::Paused], Status::Waiting).is_some() {
			let _ = self.commands.send(Command::Waiting(id));
		}
	}

	/// Cancels a transfer: what it sent is let go of on the server.
	pub fn cancel(&self, id: i64) {
		if !self.halt(id, CANCEL)
			&& let Some(row) = self.set(id, &[Status::Waiting, Status::Paused], Status::Cancelled)
		{
			let _ = self.commands.send(Command::Abort(Box::new(row)));
		}
	}

	/// Tries a failed attachment again with its risk warning accepted (Save Anyway, after the server flagged it).
	pub fn save_anyway(&self, id: i64) {
		let accepted = {
			let db = self.db.lock().unwrap();
			let Some(db) = db.as_ref() else { return };
			db.execute(
				"UPDATE drive_transfer SET fingerprint = ?2 WHERE id = ?1 AND kind = 'attachment' AND status = 'failed'",
				params![id, saving::ACKNOWLEDGED],
			)
			.unwrap_or(0)
				== 1
		};
		if accepted {
			self.retry(id);
		}
	}

	/// Tries a failed transfer again.
	pub fn retry(&self, id: i64) {
		if self.set(id, &[Status::Failed], Status::Waiting).is_some() {
			let _ = self.commands.send(Command::Waiting(id));
		}
	}

	/// Forgets the finished transfers; a failed or cancelled one whose upload may still be open on the server has it
	/// ended there too.
	pub fn clear_finished(&self) {
		let open = {
			let db = self.db.lock().unwrap();
			let Some(db) = db.as_ref() else { return };
			let open = left_open(db, None).unwrap_or_default();
			let _ = clear_finished(db, None);
			open
		};
		for row in open {
			let _ = self.commands.send(Command::Abort(Box::new(row)));
		}
		self.refresh();
	}

	/// Moves a transfer that is not under way from one of `from` to `to`; the row as it is now, or None when it was
	/// not in one of them. The engine starts a transfer only once it holds `current` and sees it still waiting, so a
	/// row changed here is never one it runs.
	fn set(&self, id: i64, from: &[Status], to: Status) -> Option<Transfer> {
		let current = self.shared.current.lock().unwrap();
		if current.as_ref().is_some_and(|(running, _)| *running == id) {
			return None;
		}
		let db = self.db.lock().unwrap();
		let mut row = transfer(db.as_ref()?, id).ok().flatten()?;
		if !from.contains(&row.status) {
			return None;
		}
		row.status = to;
		row.error = None;
		row.updated_at = now_ms();
		save(db.as_ref()?, &row).ok()?;
		drop((current, db));
		self.refresh();
		Some(row)
	}

	/// Shows the table as it is now (a control changed it).
	fn refresh(&self) {
		if let Some(db) = &*self.db.lock().unwrap() {
			publish(&self.shared, db, None);
		}
	}

	/// The network is back (or the Mac woke): what waits for it is tried now.
	pub fn wake(&self) {
		let _ = self.commands.send(Command::Wake);
	}

	/// The transfer being sent and its bytes on the server or on their way now, without copying the list (what a
	/// progress ring reads between the engine's words).
	pub fn sending(&self) -> Option<(i64, u64)> {
		let id = self.shared.current.lock().unwrap().as_ref().map(|(id, _)| *id)?;
		Some((id, self.shared.sent.load(Ordering::Relaxed)))
	}

	pub fn snapshot(&self) -> Snapshot {
		let mut snapshot = self.shared.snapshot.lock().unwrap().clone();
		if let Some((id, _)) = *self.shared.current.lock().unwrap()
			&& let Some(shown) = snapshot.transfers.iter_mut().find(|shown| shown.id == id)
		{
			shown.sent = self.shared.sent.load(Ordering::Relaxed).min(shown.size.max(0) as u64);
		}
		snapshot
	}

	/// Stops the transfer under way when it is this one (true); the engine records how it ended.
	/// Stops the thread and waits for it, whoever else still holds the uploader: its controls write nothing after.
	pub fn stop(&self) {
		self.db.lock().unwrap().take();
		self.signal_stop();
		let thread = self.thread.lock().unwrap().take();
		if let Some(thread) = thread {
			let _ = thread.join();
		}
	}

	fn signal_stop(&self) {
		if let Some((_, flag)) = &*self.shared.current.lock().unwrap() {
			flag.store(STOP, Ordering::Relaxed);
		}
		let _ = self.commands.send(Command::Stop);
	}

	fn halt(&self, id: i64, how: u8) -> bool {
		if let Some((current, flag)) = &*self.shared.current.lock().unwrap()
			&& *current == id
		{
			flag.store(how, Ordering::Relaxed);
			return true;
		}
		false
	}
}

impl Drop for Uploader {
	/// Stops the thread at the next read of a part (what it sent stays on the server for next time). It is not waited
	/// for (a request under way can take a while to give up, and this runs on the UI thread at sign-out); what it
	/// writes after is what the next start would read anyway. [`Uploader::stop`] waits.
	fn drop(&mut self) {
		self.signal_stop();
	}
}

/// How one run of a transfer ended.
#[derive(Debug)]
enum Outcome {
	Done(Box<Item>),
	/// Stopped by pause, cancel or the app quitting (the flag's value).
	Halted(u8),
	/// Try again later; `offline` when Kite could not be reached.
	Later {
		offline: bool,
		why: String,
	},
	/// Try again at once (an upload the server forgot, so a new one is opened).
	Again,
	Failed(String),
}

impl Outcome {
	fn of(error: ApiError) -> Outcome {
		match error {
			ApiError::NotSent(error) => Outcome::Later { offline: true, why: error.to_string() },
			ApiError::MaybeSent(error) => Outcome::Later { offline: false, why: error.to_string() },
			ApiError::Server(status) => Outcome::Later { offline: false, why: format!("the server answered {status}") },
			// Too many uploads in progress for the owner: later, when some finished.
			ApiError::Refused { status: 429, .. } => Outcome::Later { offline: false, why: "too many uploads".into() },
			other => Outcome::Failed(other.text()),
		}
	}
}

/// Whether the file on the Mac is still the one added (its fingerprint, the modification time and size), else the
/// failure to record (`when` says when it changed).
fn source_unchanged(row: &Transfer, when: &str) -> Result<(), Outcome> {
	match std::fs::metadata(&row.source) {
		Ok(meta) if fingerprint(&meta) == row.fingerprint => Ok(()),
		Ok(_) => Err(Outcome::Failed(format!("The file changed on this Mac {when}. Add it again."))),
		Err(_) => Err(Outcome::Failed("The file is no longer on this Mac.".into())),
	}
}

/// Whether a row goes into a folder of its batch that is still to be made (waiting, or paused): it waits for it.
fn waits_for_its_folder(rows: &[Transfer], row: &Transfer) -> bool {
	!row.folder.is_empty()
		&& rows.iter().any(|folder| {
			folder.batch == row.batch
				&& folder.kind == TransferKind::Folder
				&& folder.path() == row.folder
				&& matches!(folder.status, Status::Waiting | Status::Paused)
		})
}

struct Engine {
	api: DriveApi,
	db: Connection,
	pacing: Pacing,
	shared: Arc<Shared>,
	/// Transfers waiting to be tried again, and when.
	next_try: HashMap<i64, Instant>,
	/// The wait after the next failure.
	backoff: Duration,
	/// How often in a row a transfer's upload was found forgotten by the server.
	again: HashMap<i64, usize>,
}

/// A transfer whose upload the server forgets this often in a row fails.
const MOST_AGAIN: usize = 3;

fn now_ms() -> i64 {
	std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map_or(0, |since| since.as_millis() as i64)
}

impl Engine {
	fn run(mut self, commands: Receiver<Command>) {
		let before = now_ms() - KEEP_FINISHED_MS;
		for row in left_open(&self.db, Some(before)).unwrap_or_default() {
			self.abort(&row);
		}
		let _ = clear_finished(&self.db, Some(before));
		self.publish(None);
		loop {
			// What was asked meanwhile comes first.
			loop {
				match commands.try_recv() {
					Ok(Command::Stop) | Err(std::sync::mpsc::TryRecvError::Disconnected) => return,
					Ok(command) => self.handle(command),
					Err(std::sync::mpsc::TryRecvError::Empty) => break,
				}
			}
			let now = Instant::now();
			let rows = transfers(&self.db).unwrap_or_default();
			let next = rows
				.iter()
				.find(|row| {
					row.status == Status::Waiting
						&& self.next_try.get(&row.id).is_none_or(|at| *at <= now)
						&& !waits_for_its_folder(&rows, row)
				})
				.cloned();
			let Some(row) = next else {
				// Nothing to do until a command, or until the first transfer waiting for a later try is due.
				let wait = self.next_try.values().min().map(|at| at.saturating_duration_since(now));
				let received = match wait {
					Some(wait) => commands.recv_timeout(wait),
					None => commands.recv().map_err(|_| RecvTimeoutError::Disconnected),
				};
				match received {
					Ok(Command::Stop) | Err(RecvTimeoutError::Disconnected) => return,
					Ok(command) => self.handle(command),
					Err(RecvTimeoutError::Timeout) => {}
				}
				continue;
			};
			let flag = Arc::new(AtomicU8::new(RUN));
			{
				// A control may have paused or cancelled it since the table was read.
				let mut current = self.shared.current.lock().unwrap();
				if transfer(&self.db, row.id).ok().flatten().is_none_or(|now| now.status != Status::Waiting) {
					continue;
				}
				*current = Some((row.id, flag.clone()));
			}
			self.shared.sent.store(row.bytes_done(), Ordering::Relaxed);
			self.publish(None);
			let id = row.id;
			let outcome = self.attempt(row, &flag);
			*self.shared.current.lock().unwrap() = None;
			if self.settle(id, outcome) {
				return;
			}
		}
	}

	fn handle(&mut self, command: Command) {
		match command {
			Command::Changed | Command::Stop => {}
			Command::Waiting(id) => {
				self.next_try.remove(&id);
				self.again.remove(&id);
			}
			Command::Abort(row) => {
				self.next_try.remove(&row.id);
				self.abort(&row);
			}
			Command::Wake => {
				self.next_try.clear();
				self.backoff = self.pacing.first;
			}
		}
		self.publish(None);
	}

	/// Ends a cancelled or failed transfer's upload on the server, so its reserved space and its upload slot are free
	/// again, and forgets it in the row once the server let it go (an upload it never heard of counts). Best effort:
	/// one that could not be ended now is tried again when the row is cleared, and ends by itself after three days.
	fn abort(&self, row: &Transfer) {
		let Some(upload) = &row.upload_id else { return };
		let path = format!("/api/drive/uploads/{}", encode(upload));
		match self.api.call(Method::Delete, &path, None) {
			Ok(_) | Err(ApiError::Gone(_)) => {
				let _ = forget_upload_id(&self.db, row.id, upload);
			}
			Err(error) => eprintln!("kite-drive: ending upload {upload} on the server: {error}"),
		}
	}

	/// Records how a run ended. True when the engine is to stop.
	fn settle(&mut self, id: i64, outcome: Outcome) -> bool {
		let Ok(Some(mut row)) = transfer(&self.db, id) else { return false };
		row.updated_at = now_ms();
		let mut stop = false;
		if !matches!(outcome, Outcome::Again) {
			self.again.remove(&id);
		}
		match outcome {
			Outcome::Done(item) => {
				row.status = Status::Done;
				row.error = None;
				row.item_id = Some(item.id.clone());
				self.next_try.remove(&id);
				self.backoff = self.pacing.first;
				let _ = save(&self.db, &row);
				let parent = item.parent_id.clone();
				(self.shared.notify)(Event::Uploaded { parent, item });
			}
			Outcome::Halted(PAUSE) => {
				row.status = Status::Paused;
				let _ = save(&self.db, &row);
			}
			Outcome::Halted(CANCEL) => {
				row.status = Status::Cancelled;
				let _ = save(&self.db, &row);
				self.abort(&row);
			}
			Outcome::Halted(_) => stop = true,
			Outcome::Later { offline, why } => {
				eprintln!("kite-drive: upload {id} waits: {why}");
				self.next_try.insert(id, Instant::now() + self.backoff);
				self.backoff = (self.backoff * 2).min(self.pacing.most);
				self.publish(Some(offline));
				return false;
			}
			Outcome::Again => {
				let count = self.again.entry(id).or_default();
				*count += 1;
				if *count < MOST_AGAIN {
					return false;
				}
				self.again.remove(&id);
				row.status = Status::Failed;
				row.error = Some("Kite kept losing the upload. Try again.".into());
				let _ = save(&self.db, &row);
				self.abort(&row);
			}
			Outcome::Failed(why) => {
				// Nothing more goes into its upload (trying again opens a new one), so the server lets it go now.
				row.status = Status::Failed;
				row.error = Some(why);
				let _ = save(&self.db, &row);
				self.abort(&row);
			}
		}
		self.publish(Some(false));
		stop
	}

	fn publish(&self, offline: Option<bool>) {
		publish(&self.shared, &self.db, offline);
	}

	fn halted(flag: &AtomicU8) -> Option<Outcome> {
		match flag.load(Ordering::Relaxed) {
			RUN => None,
			how => Some(Outcome::Halted(how)),
		}
	}

	/// One run of a transfer: its folder made, or its file sent as far as it goes.
	fn attempt(&mut self, mut row: Transfer, flag: &AtomicU8) -> Outcome {
		// Where it goes: the batch's destination, or a folder the batch made.
		let parent = if row.folder.is_empty() {
			row.parent_id.clone()
		} else {
			match folder_made(&self.db, &row.batch, &row.folder) {
				Ok(Some(id)) => Some(id),
				_ => return Outcome::Failed("Its folder could not be made in Drive.".into()),
			}
		};
		match row.kind {
			TransferKind::Folder => self.make_folder(&mut row, parent),
			TransferKind::File => self.send_file(&mut row, parent, flag),
			TransferKind::Attachment => self.save_attachment(&mut row, parent),
		}
	}

	/// A mail attachment copied into Drive by the server, as the item the row names: sent again as it is after a lost
	/// answer, since the server never makes that item twice ([`saving::send`]).
	fn save_attachment(&mut self, row: &mut Transfer, parent: Option<String>) -> Outcome {
		let now = now_ms();
		row.started_at = Some(now);
		row.updated_at = now;
		let _ = save(&self.db, row);
		match saving::send(&self.api, row, parent.as_deref()) {
			Ok(item) => Outcome::Done(Box::new(item)),
			Err(saving::Refusal::Risky(risk)) => {
				// Kept for Save Anyway, which shows it before the save is sent again.
				row.risk = Some(risk.to_text());
				let _ = save(&self.db, row);
				Outcome::Failed(saving::RISK_REFUSED.into())
			}
			Err(saving::Refusal::Busy) => Outcome::Later { offline: false, why: "Kite is still saving it".into() },
			Err(saving::Refusal::Taken) => {
				// The id is another file's, so nothing was copied under it: a fresh one, kept for Try Again.
				row.item_id = Some(saving::new_item_id());
				let _ = save(&self.db, row);
				Outcome::Failed(saving::ID_TAKEN.into())
			}
			Err(saving::Refusal::Failed(why)) => Outcome::Failed(why),
			Err(saving::Refusal::Api(error)) => Outcome::of(error),
		}
	}

	fn make_folder(&mut self, row: &mut Transfer, parent: Option<String>) -> Outcome {
		let path = row.path();
		if let Ok(Some(id)) = folder_made(&self.db, &row.batch, &path) {
			return match self.api.item(&id) {
				Ok(item) => Outcome::Done(Box::new(item)),
				Err(error) => Outcome::of(error),
			};
		}
		// Asked for before and not answered (the app quit, say): it may be there.
		if let Some(started) = row.started_at {
			match self.api.find_recent(parent.as_deref(), &row.name, Kind::Folder, None, started) {
				Ok(Some(item)) => {
					let _ = note_folder(&self.db, &row.batch, &path, &item.id);
					return Outcome::Done(Box::new(item));
				}
				Ok(None) => {}
				Err(error) => return Outcome::of(error),
			}
		}
		let now = now_ms();
		row.started_at = Some(now);
		row.updated_at = now;
		let _ = save(&self.db, row);
		match self.api.create_folder(&row.name, parent.as_deref(), now) {
			Ok(item) => {
				let _ = note_folder(&self.db, &row.batch, &path, &item.id);
				Outcome::Done(Box::new(item))
			}
			Err(error) => Outcome::of(error),
		}
	}

	fn send_file(&mut self, row: &mut Transfer, parent: Option<String>, flag: &AtomicU8) -> Outcome {
		// The file as it was added, and only read.
		if let Err(outcome) = source_unchanged(row, "since it was added") {
			return outcome;
		}
		if let Some(outcome) = Self::halted(flag) {
			return outcome;
		}
		// An upload of this transfer opened before (a run that stopped, the app that quit): the item is read first,
		// since its complete may have gone through without the answer reaching us.
		if let Some(upload) = row.upload_id.clone() {
			match self.api.item(&upload) {
				Ok(item) if item.kind == Kind::File && item.size == row.size => return Outcome::Done(Box::new(item)),
				Ok(_) | Err(ApiError::Gone(_)) => {}
				Err(error) => return Outcome::of(error),
			}
		} else if row.size == 0
			&& let Some(started) = row.started_at
		{
			// An empty file is stored by its start: one asked for before may be there.
			match self.api.find_recent(parent.as_deref(), &row.name, Kind::File, Some(0), started) {
				Ok(Some(item)) => return Outcome::Done(Box::new(item)),
				Ok(None) => {}
				Err(error) => return Outcome::of(error),
			}
		}
		match self.open_upload(row, parent.as_deref()) {
			Ok(Opened::Finished(item)) => return Outcome::Done(item),
			Ok(Opened::Open) => {}
			Err(error) => return Outcome::of(error),
		}
		self.shared.sent.store(row.bytes_done(), Ordering::Relaxed);
		self.publish(Some(false));
		// The parts, then the file; once over when the server says parts are missing or must be sent again.
		for round in 0..2 {
			match self.send_parts(row, flag) {
				Ok(()) => {}
				Err(outcome) => return outcome,
			}
			// Saved again while its parts went (the same size, so no read came up short): the parts would make a file
			// of the old and the new. It fails before the file is made, and the upload is ended.
			if let Err(outcome) = source_unchanged(row, "while it was uploading") {
				return outcome;
			}
			match self.complete(row) {
				Completed::Done(item) => return Outcome::Done(Box::new(item)),
				Completed::Missing if round == 0 => {
					// What the server holds decides what goes again.
					match self.open_upload(row, parent.as_deref()) {
						Ok(Opened::Finished(item)) => return Outcome::Done(item),
						Ok(Opened::Open) => {}
						Err(error) => return Outcome::of(error),
					}
				}
				Completed::SendAgain if round == 0 => {
					row.done_parts.clear();
					let _ = save(&self.db, row);
				}
				Completed::Missing | Completed::SendAgain => {
					return Outcome::Failed("Kite could not put the file together. Try again.".into());
				}
				Completed::Forgotten => return self.forget_upload(row),
				Completed::Failed(outcome) => return outcome,
			}
		}
		Outcome::Failed("Kite could not put the file together. Try again.".into())
	}

	/// The server no longer knows the upload (expired, or ended): a new one is opened at once.
	fn forget_upload(&self, row: &mut Transfer) -> Outcome {
		row.upload_id = None;
		row.mode = None;
		row.done_parts.clear();
		row.started_at = None;
		let _ = save(&self.db, row);
		Outcome::Again
	}

	/// Opens the upload (or the one still open for this file, which the server finds by its fingerprint) and learns
	/// which parts it has.
	fn open_upload(&self, row: &mut Transfer, parent: Option<&str>) -> Result<Opened, ApiError> {
		let body = json!({
			"name": row.name,
			"size": row.size,
			"contentType": row.content_type,
			"parentId": parent,
			"fingerprint": row.fingerprint,
		});
		let now = now_ms();
		if row.started_at.is_none() || row.upload_id.is_none() {
			row.started_at = Some(now);
			let _ = save(&self.db, row);
		}
		let answer = match self.api.call(Method::Post, "/api/drive/uploads", Some(&body)) {
			// The start opens nothing twice for a file with a fingerprint (the server finds the one it opened); an
			// empty file is looked for before it is uploaded again.
			Err(ApiError::MaybeSent(_)) if row.size > 0 => {
				self.api.call(Method::Post, "/api/drive/uploads", Some(&body))?
			}
			other => other?,
		};
		if answer["complete"] == json!(true) {
			return Item::from_server(&answer["item"])
				.map(|item| Opened::Finished(Box::new(item)))
				.ok_or_else(|| ApiError::MaybeSent(HttpError::Body("no item in the answer".into())));
		}
		let id = answer["id"].as_str().filter(|id| !id.is_empty()).map(str::to_string);
		let Some(id) = id else {
			return Err(ApiError::MaybeSent(HttpError::Body("no upload id in the answer".into())));
		};
		if row.upload_id.as_deref() != Some(id.as_str()) {
			row.started_at = Some(now);
		}
		row.upload_id = Some(id);
		row.mode = answer["mode"].as_str().map(str::to_string);
		row.part_size = answer["partSize"].as_i64().unwrap_or(32 * 1024 * 1024).max(1);
		row.parts = answer["parts"].as_i64().unwrap_or(1);
		row.done_parts = answer["uploaded"]
			.as_array()
			.map(|parts| parts.iter().filter_map(Value::as_i64).collect())
			.unwrap_or_default();
		row.done_parts.sort_unstable();
		row.done_parts.dedup();
		row.updated_at = now;
		let _ = save(&self.db, row);
		Ok(Opened::Open)
	}

	/// Sends the parts the server does not have, [`PARALLEL`] at a time.
	fn send_parts(&self, row: &mut Transfer, flag: &AtomicU8) -> Result<(), Outcome> {
		let missing: VecDeque<i64> = (1..=row.parts).filter(|number| !row.done_parts.contains(number)).collect();
		if missing.is_empty() {
			return Ok(());
		}
		let queue = Mutex::new(missing);
		let (done_tx, done_rx) = channel::<Result<i64, PartError>>();
		let snapshot = row.clone();
		let direct = Mutex::new(snapshot.mode.as_deref() == Some("direct"));
		let failed = AtomicBool::new(false);
		let mut outcome: Result<(), Outcome> = Ok(());
		let sender = PartSender { api: &self.api, pacing: self.pacing, sent: &self.shared.sent };
		std::thread::scope(|scope| {
			for _ in 0..PARALLEL {
				let (queue, done_tx, snapshot, direct, failed, sender) =
					(&queue, done_tx.clone(), &snapshot, &direct, &failed, &sender);
				scope.spawn(move || {
					loop {
						if failed.load(Ordering::Relaxed) || flag.load(Ordering::Relaxed) != RUN {
							break;
						}
						let Some(number) = queue.lock().unwrap().pop_front() else { break };
						let result = sender.send_part(snapshot, number, direct, flag);
						let stop = result.is_err();
						if stop {
							failed.store(true, Ordering::Relaxed);
						}
						let _ = done_tx.send(result.map(|()| number));
						if stop {
							break;
						}
					}
				});
			}
			drop(done_tx);
			// Each part done is written down at once, so a restart sends only what is left.
			for result in done_rx {
				match result {
					Ok(number) => {
						row.done_parts.push(number);
						row.done_parts.sort_unstable();
						row.updated_at = now_ms();
						let _ = save(&self.db, row);
						self.publish(Some(false));
					}
					Err(error) if outcome.is_ok() => outcome = Err(error.outcome(flag)),
					Err(_) => {}
				}
			}
		});
		if *direct.lock().unwrap() != (row.mode.as_deref() == Some("direct")) {
			row.mode = Some("proxied".into());
			let _ = save(&self.db, row);
		}
		if let Some(halted) = Self::halted(flag) {
			return Err(halted);
		}
		outcome
	}

	/// Asks the server to make the file of the parts. A lost answer is asked again; a 404 then (the first one went
	/// through and ended the upload) is checked against the item.
	fn complete(&self, row: &Transfer) -> Completed {
		let upload = row.upload_id.clone().unwrap_or_default();
		let path = format!("/api/drive/uploads/{}/complete", encode(&upload));
		let mut answer = self.api.call(Method::Post, &path, None);
		if matches!(answer, Err(ApiError::MaybeSent(_))) {
			answer = self.api.call(Method::Post, &path, None);
		}
		match answer {
			Ok(answer) => match Item::from_server(&answer["item"]) {
				Some(item) => Completed::Done(item),
				None => Completed::Failed(Outcome::Later { offline: false, why: "no item in the answer".into() }),
			},
			Err(ApiError::Gone(_)) => match self.api.item(&upload) {
				Ok(item) if item.kind == Kind::File && item.size == row.size => Completed::Done(item),
				Ok(_) | Err(ApiError::Gone(_)) => Completed::Forgotten,
				Err(error) => Completed::Failed(Outcome::of(error)),
			},
			Err(ApiError::Refused { status: 409, message, .. }) if message.contains("missing") => Completed::Missing,
			Err(ApiError::Refused { status: 409, message, .. }) if message.contains("send the parts again") => {
				Completed::SendAgain
			}
			Err(ApiError::Refused { status: 409, message, .. }) if message.contains("cancelled") => {
				Completed::Failed(Outcome::Halted(CANCEL))
			}
			Err(error) => Completed::Failed(Outcome::of(error)),
		}
	}
}

/// What the threads sending parts share: no database (the engine writes down what they did).
struct PartSender<'a> {
	api: &'a DriveApi,
	pacing: Pacing,
	sent: &'a AtomicU64,
}

impl PartSender<'_> {
	/// One part, tried up to [`PART_TRIES`] times (sending a part again is safe: the server keeps the last).
	fn send_part(&self, row: &Transfer, number: i64, direct: &Mutex<bool>, flag: &AtomicU8) -> Result<(), PartError> {
		let mut last = PartError::Api(ApiError::Server(0));
		for attempt in 0..PART_TRIES {
			if attempt > 0 {
				std::thread::sleep(self.pacing.part);
			}
			let counted = AtomicU64::new(0);
			let via_store = *direct.lock().unwrap();
			let result = if via_store {
				self.part_direct(row, number, flag, &counted)
			} else {
				self.part_proxied(row, number, flag, &counted)
			};
			match result {
				Ok(()) => return Ok(()),
				Err(error) => {
					// What this try counted as sent did not stay.
					self.sent.fetch_sub(counted.load(Ordering::Relaxed), Ordering::Relaxed);
					match error {
						_ if flag.load(Ordering::Relaxed) != RUN => return Err(PartError::Halted),
						// Sent to the store no longer: through Kite from now on.
						PartError::Api(ApiError::Refused { status: 409, ref message, .. })
							if via_store && message.contains("parts to Kite") =>
						{
							*direct.lock().unwrap() = false;
							last = error;
						}
						PartError::Api(ApiError::NotSent(_) | ApiError::MaybeSent(_) | ApiError::Server(_))
						| PartError::Store(_) => {
							last = error;
						}
						other => return Err(other),
					}
				}
			}
		}
		Err(last)
	}

	/// A part's body: `length` bytes of the file from the part's start, read as they are sent.
	fn body(&self, row: &Transfer, number: i64) -> Result<(File, u64), PartError> {
		let mut file = File::open(&row.source).map_err(PartError::Disk)?;
		file.seek(SeekFrom::Start(((number - 1) * row.part_size) as u64)).map_err(PartError::Disk)?;
		Ok((file, row.part_length(number)))
	}

	fn part_proxied(&self, row: &Transfer, number: i64, flag: &AtomicU8, counted: &AtomicU64) -> Result<(), PartError> {
		let upload = row.upload_id.as_deref().unwrap_or_default();
		let url = self.api.url(&format!("/api/drive/uploads/{}/parts/{number}", encode(upload)));
		let (file, length) = self.body(row, number)?;
		let mut reader = Halting { inner: file.take(length), flag, sent: self.sent, counted };
		let token = self
			.api
			.credentials
			.access_token()
			.map_err(|error| PartError::Api(ApiError::SignedOut(error.to_string())))?;
		let request = Request { method: Method::Put, url: url.clone(), headers: Vec::new(), body: None }
			.bearer(&token)
			.header("Content-Type", "application/octet-stream");
		let response = self
			.api
			.transport
			.upload(request, &mut reader, length)
			.map_err(|error| PartError::Api(api_error(error)))?;
		if response.status == 401 {
			// A token that ran out meanwhile: renewed, and the part sent again by the next try.
			let _ = self.api.credentials.refresh_after_rejection(&token);
			return Err(PartError::Api(ApiError::Server(401)));
		}
		judge(&response).map(|_| ()).map_err(PartError::Api)
	}

	fn part_direct(&self, row: &Transfer, number: i64, flag: &AtomicU8, counted: &AtomicU64) -> Result<(), PartError> {
		let upload = encode(row.upload_id.as_deref().unwrap_or_default());
		let answer = self
			.api
			.call(
				Method::Post,
				&format!("/api/drive/uploads/{upload}/part-urls"),
				Some(&json!({ "partNumbers": [number] })),
			)
			.map_err(PartError::Api)?;
		let url = answer["urls"]
			.as_array()
			.and_then(|urls| urls.iter().find(|url| url["partNumber"].as_i64() == Some(number)))
			.and_then(|url| url["url"].as_str())
			.ok_or_else(|| PartError::Api(ApiError::MaybeSent(HttpError::Body("no part URL in the answer".into()))))?
			.to_string();
		let (file, length) = self.body(row, number)?;
		let mut reader = Halting { inner: file.take(length), flag, sent: self.sent, counted };
		// The store is another host: no token goes there.
		let request = Request { method: Method::Put, url, headers: Vec::new(), body: None };
		let response = self
			.api
			.transport
			.upload(request, &mut reader, length)
			.map_err(|error| PartError::Api(api_error(error)))?;
		if !response.is_success() {
			return Err(PartError::Store(response.status));
		}
		let etag = response.header("etag").map(|etag| etag.trim().trim_matches('"').to_string()).unwrap_or_default();
		if etag.is_empty() {
			return Err(PartError::Store(response.status));
		}
		self.api
			.call(Method::Put, &format!("/api/drive/uploads/{upload}/parts/{number}"), Some(&json!({ "etag": etag })))
			.map(|_| ())
			.map_err(PartError::Api)
	}
}

enum Opened {
	Open,
	/// An empty file is stored by its start.
	Finished(Box<Item>),
}

enum Completed {
	Done(Item),
	Missing,
	SendAgain,
	/// The server has no such upload, nor a file of it.
	Forgotten,
	Failed(Outcome),
}

#[derive(Debug)]
enum PartError {
	Api(ApiError),
	/// The store refused a presigned part (its URL ran out, say).
	Store(u16),
	Disk(std::io::Error),
	Halted,
}

impl PartError {
	fn outcome(self, flag: &AtomicU8) -> Outcome {
		if let Some(halted) = Engine::halted(flag) {
			return halted;
		}
		match self {
			PartError::Api(ApiError::Gone(_)) => Outcome::Again,
			PartError::Api(error) => Outcome::of(error),
			PartError::Store(status) => Outcome::Later { offline: false, why: format!("the store answered {status}") },
			PartError::Disk(error) => {
				eprintln!("kite-drive: reading a part of the file: {error}");
				Outcome::Failed("The file could not be read on this Mac.".into())
			}
			PartError::Halted => Outcome::Halted(PAUSE),
		}
	}
}

fn api_error(error: HttpError) -> ApiError {
	match error {
		HttpError::Network(_) | HttpError::Tls(_) | HttpError::InvalidUrl(_) => ApiError::NotSent(error),
		other => ApiError::MaybeSent(other),
	}
}

fn encode(id: &str) -> String {
	url::form_urlencoded::byte_serialize(id.as_bytes()).collect()
}

/// A part's bytes as the transport reads them: stops at the transfer's flag, and counts what went.
struct Halting<'a, R> {
	inner: R,
	flag: &'a AtomicU8,
	sent: &'a AtomicU64,
	counted: &'a AtomicU64,
}

impl<R: Read> Read for Halting<'_, R> {
	fn read(&mut self, buffer: &mut [u8]) -> std::io::Result<usize> {
		if self.flag.load(Ordering::Relaxed) != RUN {
			return Err(std::io::Error::other("the upload was stopped"));
		}
		let read = self.inner.read(buffer)?;
		self.sent.fetch_add(read as u64, Ordering::Relaxed);
		self.counted.fetch_add(read as u64, Ordering::Relaxed);
		Ok(read)
	}
}

#[cfg(test)]
#[path = "upload_tests.rs"]
mod tests;
