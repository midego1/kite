//! "Voorbeeld", the example module of PLAN.md 7.7: one table, one view, two outbox kinds, and a sync task, built
//! only on what a real module gets (the account's client and token, its cache, the one outbox, the engine's error
//! rules). The Agenda and Drive tracks copy its shape; the app shows it in debug builds only, and the sync tests run
//! it headless against a fake server.
//!
//! - **Local first.** A command (`create`, `rename`) writes the row at once and queues an action for the note (its
//!   entity id is the note's local id, never the server's, so a rename made before the create is sent waits behind
//!   it in the same entity's order).
//! - **Replay.** Every create carries its action's `clientId`. A create whose answer was lost goes again with the same
//!   id, and the server answers the note it already made (`replayed`), so a retry never makes two.
//! - **Errors.** A request that does not get through (offline, a 5xx, a 404) waits without counting and fails the
//!   step, so the engine backs this task off alone (and reads the JMAP session again on a 404). A 403 for a scope of
//!   its own (`example:`) is returned as it is, and the engine hides the module; a 403 for another scope, or a 4xx
//!   for the note itself, counts against that one action.
//! - **Its table.** A real module adds its tables as numbered migrations in `schema.rs` (in its own pull request).
//!   The example creates its table itself in [`DomainSync::start`], so release databases never carry it.

use rusqlite::{Connection, OptionalExtension, params};
use serde_json::{Value, json};

use crate::http::{HttpError, Method};
use crate::jmap::{JmapClient, JmapError};
use crate::outbox::Action;
use crate::sync::{DomainContext, DomainSync, Outcome, SyncError, SyncEvent};

pub const NAME: &str = "example";
pub const SCOPE_PREFIX: &str = "example:";
/// Create a note: `{ "title": … }`.
pub const CREATE: &str = "example.create";
/// Rename a note: `{ "title": … }`.
pub const RENAME: &str = "example.rename";
pub const NOTES_PATH: &str = "/api/example/notes";

const TABLE: &str = "CREATE TABLE IF NOT EXISTS example_note (
  id TEXT PRIMARY KEY,
  server_id TEXT UNIQUE,
  title TEXT NOT NULL,
  updated_at INTEGER NOT NULL
)";

/// A note as the view shows it.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Note {
	pub id: String,
	pub server_id: Option<String>,
	pub title: String,
}

/// The notes, newest first (for the view; any connection to the cache).
pub fn notes(db: &Connection) -> rusqlite::Result<Vec<Note>> {
	if !table_exists(db)? {
		return Ok(Vec::new());
	}
	let mut statement =
		db.prepare_cached("SELECT id, server_id, title FROM example_note ORDER BY updated_at DESC, id")?;
	let rows =
		statement.query_map([], |row| Ok(Note { id: row.get(0)?, server_id: row.get(1)?, title: row.get(2)? }))?;
	rows.collect()
}

/// The rail's count.
pub fn count(db: &Connection) -> rusqlite::Result<i64> {
	if !table_exists(db)? {
		return Ok(0);
	}
	db.query_row("SELECT count(*) FROM example_note", [], |row| row.get(0))
}

fn table_exists(db: &Connection) -> rusqlite::Result<bool> {
	Ok(db
		.query_row("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'example_note'", [], |_| Ok(()))
		.optional()?
		.is_some())
}

/// A command for [`SyncCommand::Domain`](crate::sync::SyncCommand::Domain).
pub fn create_command(title: &str) -> Value {
	json!({ "create": { "title": title } })
}

pub fn rename_command(id: &str, title: &str) -> Value {
	json!({ "rename": { "id": id, "title": title } })
}

/// The sync task.
#[derive(Default)]
pub struct ExampleSync;

impl DomainSync for ExampleSync {
	fn name(&self) -> &'static str {
		NAME
	}

	fn scope_prefix(&self) -> &'static str {
		SCOPE_PREFIX
	}

	fn start(&mut self, context: &mut DomainContext<'_>) -> Outcome<()> {
		context.db.execute_batch(TABLE)?;
		Ok(())
	}

	fn handle(&mut self, command: Value, context: &mut DomainContext<'_>) -> Outcome<()> {
		if let Some(title) = command["create"]["title"].as_str() {
			let id = format!("local-{}", crate::outbox::new_client_id());
			// The outbox first: a failed local write then only hides the note until the server's list comes back.
			context.outbox.push(CREATE, &id, &json!({ "title": title }), context.now)?;
			context.db.execute(
				"INSERT INTO example_note (id, title, updated_at) VALUES (?1, ?2, ?3)",
				params![id, title, context.now],
			)?;
		} else if let (Some(id), Some(title)) = (command["rename"]["id"].as_str(), command["rename"]["title"].as_str())
		{
			context.outbox.push(RENAME, id, &json!({ "title": title }), context.now)?;
			context.db.execute(
				"UPDATE example_note SET title = ?2, updated_at = ?3 WHERE id = ?1",
				params![id, title, context.now],
			)?;
		} else {
			return Ok(());
		}
		(context.notify)(SyncEvent::DomainChanged(NAME));
		Ok(())
	}

	fn step(&mut self, context: &mut DomainContext<'_>) -> Outcome<bool> {
		// No session (offline, the demo): edits wait in the outbox.
		let Some(client) = context.client else { return Ok(false) };
		if let Some(action) = context.outbox.ready(NAME, context.now)?.into_iter().next() {
			self.send(client, &action, context)?;
			return Ok(true);
		}
		if context.due {
			self.refresh(client, context)?;
			return Ok(true);
		}
		Ok(false)
	}
}

impl ExampleSync {
	/// Sends one action. Ok when it is settled (done, or refused and counted); an error when the request did not get
	/// through, after which the action waits without counting.
	fn send(&self, client: &JmapClient, action: &Action, context: &DomainContext<'_>) -> Outcome<()> {
		let title = action.payload["title"].as_str().unwrap_or_default();
		let result = match action.kind.as_str() {
			CREATE => client
				.api(Method::Post, NOTES_PATH, Some(&json!({ "clientId": action.client_id, "title": title })))
				.and_then(|response| response.json().map_err(JmapError::Http)),
			RENAME => {
				let server_id: Option<String> = context
					.db
					.query_row("SELECT server_id FROM example_note WHERE id = ?1", params![action.entity_id], |row| {
						row.get(0)
					})
					.optional()?
					.flatten();
				let Some(server_id) = server_id else {
					// The note was never made on the server (its create was given up): nothing to rename.
					context.outbox.drop_actions(&[action])?;
					return Ok(());
				};
				client
					.api(Method::Patch, &format!("{NOTES_PATH}/{server_id}"), Some(&json!({ "title": title })))
					.and_then(|response| response.json().map_err(JmapError::Http))
			}
			_ => {
				context.outbox.drop_actions(&[action])?;
				return Ok(());
			}
		};
		match result {
			Ok(note) => {
				if action.kind == CREATE
					&& let Some(server_id) = note["id"].as_str()
				{
					context.db.execute(
						"UPDATE example_note SET server_id = ?2 WHERE id = ?1",
						params![action.entity_id, server_id],
					)?;
				}
				context.outbox.done(&[action])?;
				(context.notify)(SyncEvent::DomainChanged(NAME));
				Ok(())
			}
			// Signed out, or the module's own scope is missing: the engine's to handle (the action stays).
			Err(error) if own_scope_missing(&error) || matches!(error, JmapError::Auth(_)) => Err(error.into()),
			// Another scope, or a refusal of this note itself: count it against the action.
			Err(error @ (JmapError::InsufficientScope(_) | JmapError::Status(400 | 402 | 403 | 405..=499, _)))
				if !error.is_transient() =>
			{
				let given_up = context.outbox.refused(&[action], &error.to_string(), context.now)?;
				if !given_up.is_empty() {
					// The server's list will say what the note really is.
					eprintln!("kite-sync: example: gave up {} on {}: {error}", action.kind, action.entity_id);
				}
				Ok(())
			}
			// It did not get through (offline, a 5xx, a 404, an unreadable answer): wait, do not count.
			Err(error) => {
				let delay = if error.is_transient() { 5 } else { 30 };
				context.outbox.postpone(&[action], &error.to_string(), context.now, delay)?;
				Err(error.into())
			}
		}
	}

	/// Reads the server's notes: each one the server has takes its title, unless an edit of it waits here; a note
	/// the server no longer has is removed, unless it waits to be created.
	fn refresh(&self, client: &JmapClient, context: &DomainContext<'_>) -> Outcome<()> {
		let list = client.api(Method::Get, NOTES_PATH, None)?.json().map_err(JmapError::Http)?;
		let Some(items) = list["notes"].as_array() else {
			return Err(SyncError::Jmap(JmapError::Http(HttpError::Body("no notes in the answer".into()))));
		};
		let waiting = context.outbox.pending(NAME)?;
		let waits = |local: &str| waiting.iter().any(|action| action.entity_id == local);
		let transaction = context.db.unchecked_transaction()?;
		let mut seen = Vec::new();
		for item in items {
			let (Some(server_id), Some(title)) = (item["id"].as_str(), item["title"].as_str()) else { continue };
			seen.push(server_id.to_string());
			let local: Option<String> = transaction
				.query_row("SELECT id FROM example_note WHERE server_id = ?1", params![server_id], |row| row.get(0))
				.optional()?;
			match local {
				Some(local) if waits(&local) => {}
				Some(local) => {
					transaction.execute("UPDATE example_note SET title = ?2 WHERE id = ?1", params![local, title])?;
				}
				None => {
					transaction.execute(
						"INSERT INTO example_note (id, server_id, title, updated_at) VALUES (?1, ?1, ?2, ?3)",
						params![server_id, title, context.now],
					)?;
				}
			}
		}
		let held: Vec<(String, Option<String>)> = {
			let mut statement = transaction.prepare("SELECT id, server_id FROM example_note")?;
			let rows = statement.query_map([], |row| Ok((row.get(0)?, row.get(1)?)))?;
			rows.collect::<rusqlite::Result<_>>()?
		};
		for (local, server_id) in held {
			let gone = match &server_id {
				Some(server_id) => !seen.contains(server_id),
				None => !waits(&local),
			};
			if gone && !waits(&local) {
				transaction.execute("DELETE FROM example_note WHERE id = ?1", params![local])?;
			}
		}
		transaction.commit()?;
		(context.notify)(SyncEvent::DomainChanged(NAME));
		Ok(())
	}
}

fn own_scope_missing(error: &JmapError) -> bool {
	matches!(error, JmapError::InsufficientScope(scopes) if scopes.iter().any(|scope| scope.starts_with(SCOPE_PREFIX)))
}
