//! Writing the Agenda (A2, PLAN.md 7.3): what a create, an edit, a move or a delete does to the local copy at once,
//! and the request the outbox sends for it later (B9's routes, with ids made here so a replay is safe).
//!
//! - **Kinds.** `calendar.create` (`POST /api/calendar/events` with the new event's `id`), `calendar.update` (`PATCH`
//!   of the event, or of an occurrence with `scope: "following"` and a `newId` for the series that starts there),
//!   `calendar.occurrence` ("only this": `PATCH` of the occurrence with `scope: "occurrence"` and a `newId` for the
//!   event it becomes) and `calendar.delete` (`DELETE`, with the same scopes).
//! - **Entities.** An action's entity is the event or series it changes (for a create, the new id): the actions of
//!   one series go in order, and the rows they make locally (a split's new series) are kept from the sync until the
//!   series has nothing waiting.
//! - **Ids.** `evt_` and 32 hex digits, which B9 accepts as a client id (`evt_` followed by 21 to 36 of
//!   `[A-Za-z0-9_-]`). A retry with the same id is answered with what the first one made (`replayed`).
//! - **Monthly series** keep the day of the month they repeat on in their own zone: a series moved within its date
//!   keeps its anchor, one moved to another date there repeats on that one (as the web's editor, after #616).
//!
//! Everything here is pure: [`plan`] reads the stored event and returns the local writes and the request;
//! [`super::store`] applies the writes, and the sync task sends the request.

use chrono::Datelike;
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value, json};

use super::layout;
use super::{Event, EventFields, Repeat, Zone};

/// Create an event.
pub const CREATE: &str = "calendar.create";
/// Change an event, a whole series or a series from one occurrence on.
pub const UPDATE: &str = "calendar.update";
/// Change one occurrence of a series only.
pub const OCCURRENCE: &str = "calendar.occurrence";
/// Delete an event, a series, a series from an occurrence on, or one occurrence.
pub const DELETE: &str = "calendar.delete";

/// Which part of a series a change is for (PLAN.md 7.4: "Alleen deze", "Deze en volgende", "Alle").
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Scope {
	Only,
	Following,
	All,
}

/// What the editor (or a drag) sets. Times are Unix milliseconds.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct Fields {
	pub title: String,
	#[serde(default)]
	pub description: String,
	#[serde(default)]
	pub location: String,
	#[serde(default)]
	pub attendees: Vec<String>,
	#[serde(default)]
	pub color: String,
	/// `none`, `daily`, `weekly`, `monthly` or `weekdays`.
	#[serde(default = "no_repeat")]
	pub repeat: String,
	#[serde(default)]
	pub repeat_days: Vec<u8>,
	/// The zone the event repeats in (an IANA name); None for the Mac's.
	#[serde(default)]
	pub time_zone: Option<String>,
	pub starts_at: i64,
	pub ends_at: i64,
	/// The mailbox that sends the invitations, and its address (what the server sends them from).
	#[serde(default)]
	pub mailbox_id: Option<String>,
	#[serde(default)]
	pub from: Option<String>,
}

fn no_repeat() -> String {
	"none".into()
}

impl Fields {
	/// An event's fields as stored (a drag changes only the times).
	pub fn of(event: &Event) -> Fields {
		Fields {
			title: event.title.clone(),
			description: event.description.clone(),
			location: event.location.clone(),
			attendees: event.attendees.clone(),
			color: event.color.clone(),
			repeat: event.repeat.as_str().into(),
			repeat_days: event.repeat_days.clone(),
			time_zone: event.time_zone.clone(),
			starts_at: event.starts_at,
			ends_at: event.ends_at,
			mailbox_id: event.mailbox_id.clone(),
			from: None,
		}
	}

	fn repeat(&self) -> Repeat {
		Repeat::parse(&self.repeat)
	}

	/// The attendees as the server keeps them: trimmed, only what looks like an address.
	pub fn guests(&self) -> Vec<String> {
		self.attendees
			.iter()
			.map(|address| address.trim().to_string())
			.filter(|address| looks_like_address(address))
			.collect()
	}
}

/// The server's test for an attendee (`/^\S+@\S+\.\S+$/`).
pub fn looks_like_address(text: &str) -> bool {
	if text.chars().any(char::is_whitespace) {
		return false;
	}
	let Some((local, domain)) = text.split_once('@') else { return false };
	let Some(dot) = domain.rfind('.') else { return false };
	!local.is_empty() && dot > 0 && dot + 1 < domain.len()
}

/// What the view asks for, as it travels to the sync task (`calendar::sync::write`).
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "lowercase")]
pub enum Change {
	Create {
		/// The id to make it with (undoing a delete makes it again with its own id), else a new one.
		#[serde(default)]
		id: Option<String>,
		fields: Fields,
	},
	/// `at` is the start of the occurrence it was asked for (None for the event or series itself). `new_id` is the
	/// id of the event or series a change to part of a series makes (made here when None), so the view and the sync
	/// task, which both plan the change, give it the same one.
	Update {
		id: String,
		at: Option<i64>,
		scope: Scope,
		fields: Fields,
		#[serde(default)]
		new_id: Option<String>,
	},
	Delete {
		id: String,
		at: Option<i64>,
		scope: Scope,
	},
}

impl Change {
	/// An edit, with the id of what it makes still to be chosen ([`Change::with_ids`]).
	pub fn update(id: impl Into<String>, at: Option<i64>, scope: Scope, fields: Fields) -> Change {
		Change::Update { id: id.into(), at, scope, fields, new_id: None }
	}

	/// The change with the ids of what it makes chosen now: a create's id, and the new event or series of a change
	/// to part of a series. Whoever plans it after this (the view, then the sync task) makes the same rows.
	pub fn with_ids(self) -> Change {
		match self {
			Change::Create { id: None, fields } => Change::Create { id: Some(new_event_id()), fields },
			Change::Update {
				id,
				at: Some(at),
				scope: scope @ (Scope::Only | Scope::Following),
				fields,
				new_id: None,
			} => Change::Update { id, at: Some(at), scope, fields, new_id: Some(new_event_id()) },
			other => other,
		}
	}
}

/// A local write, applied in one transaction with the action that sends it.
#[derive(Clone, Debug, PartialEq)]
pub enum LocalWrite {
	/// A row, new or changed (marked as not confirmed yet).
	Put(Box<Event>),
	Remove(String),
}

/// The request an action sends: the method, the event or occurrence id it is for (None for a create) and the body.
#[derive(Clone, Debug, PartialEq)]
pub struct Request {
	pub method: &'static str,
	pub target: Option<String>,
	pub body: Value,
}

/// What a change does.
#[derive(Clone, Debug, PartialEq)]
pub struct Plan {
	/// The outbox kind.
	pub kind: &'static str,
	/// The event or series it is about (a create's new id).
	pub entity: String,
	pub request: Request,
	/// A second request the same action sends once the first is taken: a new event with guests that is to send no
	/// invitations is made without them and then given them by a `PATCH` without `from` (the server invites on a
	/// create whenever it names guests and a mailbox, and a `PATCH` cannot set a mailbox).
	pub then: Option<Request>,
	pub local: Vec<LocalWrite>,
	/// The event's attendees are sent invitations or updates when the server takes it.
	pub invites: bool,
}

/// Why a change cannot be made.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum PlanError {
	/// The event is not here (deleted meanwhile).
	Gone,
	/// No title, or an end not after the start.
	Invalid(&'static str),
	/// The series has no occurrence at that time any more.
	NoOccurrence,
}

impl std::fmt::Display for PlanError {
	fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
		match self {
			PlanError::Gone => write!(f, "This event was deleted meanwhile"),
			PlanError::Invalid(why) => write!(f, "{why}"),
			PlanError::NoOccurrence => write!(f, "This occurrence is no longer in the series"),
		}
	}
}

impl std::error::Error for PlanError {}

/// A new event id (`evt_` and 32 hex digits).
pub fn new_event_id() -> String {
	format!("evt_{}", crate::outbox::new_client_id())
}

/// Whether an id is one B9 accepts from a client (`isClientEventId`).
pub fn is_client_id(id: &str) -> bool {
	id.strip_prefix("evt_").is_some_and(|rest| {
		(21..=36).contains(&rest.len())
			&& rest.bytes().all(|byte| byte.is_ascii_alphanumeric() || byte == b'_' || byte == b'-')
	})
}

/// The occurrence id the routes take (`<series>@<start ms>`).
pub fn occurrence_id(series: &str, at: i64) -> String {
	format!("{series}@{at}")
}

/// The day of the month a monthly series repeats on, in its zone: the anchor it had while it stays on the date it
/// was on there (`previous`, with that anchor), else the new start's day.
pub fn anchor_day(zone: Zone, starts_at: i64, previous: Option<(i64, Option<i64>)>) -> i64 {
	let day = |at: i64| layout::date_of(zone, at);
	if let Some((before, anchor)) = previous
		&& day(before) == day(starts_at)
	{
		return anchor.unwrap_or_else(|| day(before).day() as i64);
	}
	day(starts_at).day() as i64
}

/// The zone a new event or a changed one repeats in: the one chosen, else the event's own, else the Mac's.
fn zone_name(fields: &Fields, stored: Option<&Event>, mac: Zone) -> String {
	fields
		.time_zone
		.clone()
		.filter(|name| !name.trim().is_empty())
		.or_else(|| stored.and_then(|event| event.time_zone.clone()))
		.unwrap_or_else(|| mac.name())
}

/// Turns a change into its local writes and request. `stored` is the event or series as held here (None for a
/// create); `may_invite` says whether this sign-in may send mail (`mail:send`), without which invitations are left
/// out and the event is saved without them.
pub fn plan(change: &Change, stored: Option<&Event>, mac: Zone, may_invite: bool) -> Result<Plan, PlanError> {
	match change {
		Change::Create { id, fields } => {
			check(fields)?;
			let id = id.clone().filter(|id| is_client_id(id)).unwrap_or_else(new_event_id);
			let zone = zone_name(fields, None, mac);
			let event = local_event(&id, fields, &zone, None, None);
			let mut body = body_of(fields, &event, &zone);
			body.insert("id".into(), json!(id));
			let guests = fields.guests();
			// Invitations go out from the event's mailbox when a sender was chosen and this sign-in may send mail.
			// The mailbox is sent either way: it is what later updates are sent from, and a `PATCH` cannot set it.
			let invites = may_invite && !guests.is_empty() && fields.mailbox_id.is_some() && fields.from.is_some();
			if let Some(mailbox) = &fields.mailbox_id {
				body.insert("mailboxId".into(), json!(mailbox));
			}
			if invites {
				body.insert("from".into(), json!(fields.from));
			}
			let request = Request { method: "POST", target: None, body: Value::Object(body) };
			let (request, then) = if !invites && fields.mailbox_id.is_some() && !guests.is_empty() {
				quiet(&request)
			} else {
				(request, None)
			};
			Ok(Plan { kind: CREATE, entity: id, request, then, local: vec![LocalWrite::Put(Box::new(event))], invites })
		}
		Change::Update { at, scope, fields, new_id, .. } => {
			check(fields)?;
			let stored = stored.ok_or(PlanError::Gone)?;
			let new_id = new_id.clone().filter(|id| is_client_id(id)).unwrap_or_else(new_event_id);
			update(stored, *at, *scope, fields, mac, may_invite, new_id)
		}
		Change::Delete { at, scope, .. } => {
			let stored = stored.ok_or(PlanError::Gone)?;
			delete(stored, *at, *scope)
		}
	}
}

fn check(fields: &Fields) -> Result<(), PlanError> {
	if fields.title.trim().is_empty() {
		return Err(PlanError::Invalid("Give the event a title"));
	}
	if fields.ends_at <= fields.starts_at {
		return Err(PlanError::Invalid("The event must end after it starts"));
	}
	Ok(())
}

/// The scope that applies: a single event, or the series' first occurrence asked for "this and following", is the
/// whole of it.
fn effective_scope(stored: &Event, at: Option<i64>, scope: Scope) -> (Scope, Option<i64>) {
	match (stored.repeat, at) {
		(Repeat::None, _) | (_, None) => (Scope::All, None),
		(_, Some(at)) if scope == Scope::Following && at <= stored.starts_at => (Scope::All, Some(at)),
		(_, Some(at)) => (scope, Some(at)),
	}
}

/// Whether the series has an occurrence starting at `at` (`hasOccurrence`, and not left out).
fn has_occurrence(series: &Event, at: i64) -> bool {
	series.repeat != Repeat::None
		&& at >= series.starts_at
		&& series.repeat_until.is_none_or(|until| at < until)
		&& !series.is_excluded(at)
}

fn update(
	stored: &Event,
	at: Option<i64>,
	scope: Scope,
	fields: &Fields,
	mac: Zone,
	may_invite: bool,
	new_id: String,
) -> Result<Plan, PlanError> {
	let (scope, at) = effective_scope(stored, at, scope);
	if let Some(at) = at
		&& !has_occurrence(stored, at)
	{
		return Err(PlanError::NoOccurrence);
	}
	let guests = fields.guests();
	// Updates go to the attendees from the event's own mailbox, when there is one and this sign-in may send.
	let invites = may_invite && !guests.is_empty() && stored.mailbox_id.is_some() && fields.from.is_some();
	let zone = zone_name(fields, Some(stored), mac);
	let series_zone = Zone::parse(Some(&zone));
	let mut fields = fields.clone();
	match scope {
		Scope::All => {
			// An occurrence moved with "all" moves the series by as much, on the wall clock of its zone.
			if let Some(at) = at {
				let duration = fields.ends_at - fields.starts_at;
				let shift = series_zone.wall_ms(fields.starts_at) - series_zone.wall_ms(at);
				fields.starts_at = series_zone.instant_ms(series_zone.wall_ms(stored.starts_at) + shift);
				fields.ends_at = fields.starts_at + duration;
			}
			let anchor = Some((stored.starts_at, stored.repeat_anchor_day));
			let mut event = local_event(&stored.id, &fields, &zone, anchor, Some(stored));
			event.repeat_until = if event.repeat == Repeat::None { None } else { stored.repeat_until };
			event.excluded = stored.excluded.clone();
			let mut body = body_of(&fields, &event, &zone);
			if invites {
				body.insert("from".into(), json!(fields.from));
			}
			Ok(Plan {
				kind: UPDATE,
				entity: stored.id.clone(),
				request: Request { method: "PATCH", target: Some(stored.id.clone()), body: Value::Object(body) },
				then: None,
				local: vec![LocalWrite::Put(Box::new(event))],
				invites,
			})
		}
		Scope::Following => {
			let at = at.unwrap_or(stored.starts_at);
			let anchor = Some((at, stored.repeat_anchor_day));
			let mut split = local_event(&new_id, &fields, &zone, anchor, Some(stored));
			split.repeat_until = if split.repeat == Repeat::None { None } else { stored.repeat_until };
			split.excluded = stored.excluded.clone();
			let mut series = stored.clone();
			series.repeat_until = Some(at);
			let mut body = body_of(&fields, &split, &zone);
			body.insert("scope".into(), json!("following"));
			body.insert("newId".into(), json!(new_id));
			if invites {
				body.insert("from".into(), json!(fields.from));
			}
			Ok(Plan {
				kind: UPDATE,
				entity: stored.id.clone(),
				request: Request {
					method: "PATCH",
					target: Some(occurrence_id(&stored.id, at)),
					body: Value::Object(body),
				},
				then: None,
				local: vec![LocalWrite::Put(Box::new(series)), LocalWrite::Put(Box::new(split))],
				invites,
			})
		}
		Scope::Only => {
			let at = at.unwrap_or(stored.starts_at);
			fields.repeat = "none".into();
			fields.repeat_days = Vec::new();
			let single = local_event(&new_id, &fields, &zone, None, Some(stored));
			let mut series = stored.clone();
			series.excluded.push(at);
			series.excluded.sort_unstable();
			series.excluded.dedup();
			let mut body = body_of(&fields, &single, &zone);
			body.insert("scope".into(), json!("occurrence"));
			body.insert("newId".into(), json!(new_id));
			if invites {
				body.insert("from".into(), json!(fields.from));
			}
			Ok(Plan {
				kind: OCCURRENCE,
				entity: stored.id.clone(),
				request: Request {
					method: "PATCH",
					target: Some(occurrence_id(&stored.id, at)),
					body: Value::Object(body),
				},
				then: None,
				local: vec![LocalWrite::Put(Box::new(series)), LocalWrite::Put(Box::new(single))],
				invites,
			})
		}
	}
}

fn delete(stored: &Event, at: Option<i64>, scope: Scope) -> Result<Plan, PlanError> {
	let (scope, at) = effective_scope(stored, at, scope);
	if let Some(at) = at
		&& !has_occurrence(stored, at)
	{
		return Err(PlanError::NoOccurrence);
	}
	let (target, body, local, kind) = match (scope, at) {
		(Scope::Only, Some(at)) => {
			let mut series = stored.clone();
			series.excluded.push(at);
			series.excluded.sort_unstable();
			series.excluded.dedup();
			(
				occurrence_id(&stored.id, at),
				json!({ "scope": "occurrence" }),
				vec![LocalWrite::Put(Box::new(series))],
				DELETE,
			)
		}
		(Scope::Following, Some(at)) => {
			let mut series = stored.clone();
			series.repeat_until = Some(at);
			(
				occurrence_id(&stored.id, at),
				json!({ "scope": "following" }),
				vec![LocalWrite::Put(Box::new(series))],
				DELETE,
			)
		}
		_ => (stored.id.clone(), json!({}), vec![LocalWrite::Remove(stored.id.clone())], DELETE),
	};
	Ok(Plan {
		kind,
		entity: stored.id.clone(),
		request: Request { method: "DELETE", target: Some(target), body },
		then: None,
		local,
		invites: false,
	})
}

/// The row a change leaves here until the server answers: the fields, in the zone chosen, with the anchor worked out.
fn local_event(
	id: &str,
	fields: &Fields,
	zone: &str,
	previous: Option<(i64, Option<i64>)>,
	stored: Option<&Event>,
) -> Event {
	let repeat = fields.repeat();
	let anchor = (repeat == Repeat::Monthly).then(|| anchor_day(Zone::parse(Some(zone)), fields.starts_at, previous));
	let mut repeat_days: Vec<u8> = fields.repeat_days.iter().copied().filter(|day| *day <= 6).collect();
	repeat_days.sort_unstable();
	repeat_days.dedup();
	Event::new(EventFields {
		key: 0,
		id: id.to_string(),
		mailbox_id: fields.mailbox_id.clone().or_else(|| stored.and_then(|event| event.mailbox_id.clone())),
		title: fields.title.trim().to_string(),
		description: fields.description.trim().to_string(),
		location: fields.location.trim().to_string(),
		attendees: fields.guests(),
		color: if fields.color.is_empty() { "#2563eb".into() } else { fields.color.clone() },
		repeat,
		repeat_days: if repeat == Repeat::Weekdays { repeat_days } else { Vec::new() },
		repeat_anchor_day: anchor,
		repeat_until: None,
		excluded: Vec::new(),
		time_zone: Some(zone.to_string()),
		starts_at: fields.starts_at,
		ends_at: fields.ends_at,
		status: stored.map_or_else(|| "confirmed".into(), |event| event.status.clone()),
		organizer: stored.and_then(|event| event.organizer.clone()),
	})
}

/// The fields every create and `PATCH` carries (the routes check the title and times on each).
fn body_of(fields: &Fields, event: &Event, zone: &str) -> Map<String, Value> {
	let mut body = Map::new();
	body.insert("title".into(), json!(event.title));
	body.insert("description".into(), json!(event.description));
	body.insert("location".into(), json!(event.location));
	body.insert("attendees".into(), json!(fields.guests()));
	body.insert("color".into(), json!(event.color));
	body.insert("repeat".into(), json!(event.repeat.as_str()));
	body.insert("repeatDays".into(), json!(event.repeat_days));
	if let Some(anchor) = event.repeat_anchor_day {
		body.insert("repeatAnchorDay".into(), json!(anchor));
	}
	body.insert("timeZone".into(), json!(zone));
	body.insert("startsAt".into(), json!(super::sync::iso(event.starts_at)));
	body.insert("endsAt".into(), json!(super::sync::iso(event.ends_at)));
	body
}

/// A create that is to send no invitations although it names guests and a mailbox: made without the guests, then
/// given them by a `PATCH` of the whole event without `from`, which sends nothing.
fn quiet(create: &Request) -> (Request, Option<Request>) {
	let mut first = create.body.clone();
	let mut second = create.body.clone();
	if let Some(map) = first.as_object_mut() {
		map.remove("from");
		map.insert("attendees".into(), json!([]));
	}
	let target = create.body["id"].as_str().map(str::to_string);
	if let Some(map) = second.as_object_mut() {
		for key in ["id", "mailboxId", "from"] {
			map.remove(key);
		}
	}
	(
		Request { method: "POST", target: None, body: first },
		target.map(|target| Request { method: "PATCH", target: Some(target), body: second }),
	)
}

/// An outbox payload without invitations (no leave to send mail, or the server refused them: a guest whose mail
/// bounced): an edit loses its `from`; a create keeps its mailbox and gets its guests from a second request that
/// sends nothing ([`Plan::then`]). The event is saved, and the person told.
pub fn without_invites(payload: &Value) -> Value {
	let mut payload = payload.clone();
	let request = request_of(&payload);
	if request.method == "POST" && payload["then"].is_null() {
		let guests = request.body["attendees"].as_array().is_some_and(|guests| !guests.is_empty());
		if guests && request.body["mailboxId"].is_string() {
			let (first, then) = quiet(&request);
			payload["body"] = first.body;
			payload["then"] = then.map_or(Value::Null, |then| request_json(&then));
		}
	}
	if let Some(map) = payload["body"].as_object_mut() {
		map.remove("from");
	}
	payload["invites"] = json!(false);
	payload
}

/// Whether sending the action's request again cannot send its invitations twice: a create and a change to part of a
/// series carry an id the server answers a retry by (`replayed`), and a request without `from` invites nobody.
pub fn replay_safe(payload: &Value) -> bool {
	let body = &payload["body"];
	payload["invites"] != json!(true) || body["id"].is_string() || body["newId"].is_string()
}

fn request_json(request: &Request) -> Value {
	json!({ "method": request.method, "target": request.target, "body": request.body })
}

/// The request with the server's answer to an id it would not take (`ID_TAKEN`): a new one in its place.
pub fn with_new_id(body: &Value, old: &str, new: &str) -> Value {
	let mut body = body.clone();
	if let Some(map) = body.as_object_mut() {
		for key in ["id", "newId"] {
			if map.get(key).and_then(Value::as_str) == Some(old) {
				map.insert(key.into(), json!(new));
			}
		}
	}
	body
}

/// Whether a request would send invitations: an edit with a sender, or a create naming guests and a mailbox.
fn invites_in(request: &Request) -> bool {
	let guests = request.body["attendees"].as_array().is_some_and(|guests| !guests.is_empty());
	request.body["from"].is_string() || (request.method == "POST" && guests && request.body["mailboxId"].is_string())
}

/// What the server said about a write it would not do, from its status and body.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Refusal {
	/// Another account's event has the id: make a new one.
	IdTaken(String),
	/// The event is gone (`EVENT_NOT_FOUND`): it goes here too.
	EventGone,
	/// The occurrence, or the rest of the series, is gone (`OCCURRENCE_GONE`): nothing left to change.
	OccurrenceGone,
	/// The invitations were refused (no `mail:send`, or a guest's mail bounced): save without them.
	Invites(String),
	/// A 404 without a code: the module's guard (it may be off), so the session is read again.
	Unknown404,
	/// Anything else the server will not do; counted against the action.
	Other(String),
}

/// Reads a refusal (a 4xx) of a write.
pub fn refusal(status: u16, body: &str, request: &Request) -> Refusal {
	let answer: Value = serde_json::from_str(body).unwrap_or(Value::Null);
	let code = answer["code"].as_str().unwrap_or_default();
	let error = answer["error"].as_str().unwrap_or(body).chars().take(300).collect::<String>();
	match (status, code) {
		(409, "ID_TAKEN") => {
			let taken = ["id", "newId"]
				.iter()
				.find_map(|key| request.body[*key].as_str())
				.map(str::to_string)
				.unwrap_or_default();
			Refusal::IdTaken(taken)
		}
		(404, "EVENT_NOT_FOUND") => Refusal::EventGone,
		(404, "OCCURRENCE_GONE") => Refusal::OccurrenceGone,
		(404, _) => Refusal::Unknown404,
		(409, "SUPPRESSED_RECIPIENT") => Refusal::Invites(error),
		(403, _) if invites_in(request) => Refusal::Invites(error),
		_ => Refusal::Other(error),
	}
}

/// The rows a write's answer names: changed rows (the server's, to store) and removed ids. `POST` answers
/// `{ event }`, `PATCH` and `DELETE` `{ changed, removed }`; either may add `replayed: true`.
pub fn answer_rows(answer: &Value) -> (Vec<Value>, Vec<String>, bool) {
	let mut changed: Vec<Value> = answer["changed"].as_array().cloned().unwrap_or_default();
	if answer["event"].is_object() {
		changed.push(answer["event"].clone());
	}
	let removed = answer["removed"]
		.as_array()
		.map(|ids| ids.iter().filter_map(|id| id.as_str().map(str::to_string)).collect())
		.unwrap_or_default();
	(changed, removed, answer["replayed"] == json!(true))
}

/// The ids a waiting action keeps from the sync: its entity and the rows it makes (`id`, `newId`).
pub fn held_ids(entity: &str, payload: &Value) -> Vec<String> {
	let mut ids = vec![entity.to_string()];
	for key in ["id", "newId"] {
		if let Some(id) = payload["body"][key].as_str() {
			ids.push(id.to_string());
		}
	}
	ids
}

/// The outbox payload of a plan: the request (and the one after it), and what the person is told about it later.
pub fn payload(plan: &Plan, title: &str) -> Value {
	json!({
		"method": plan.request.method,
		"target": plan.request.target,
		"body": plan.request.body,
		"then": plan.then.as_ref().map(request_json),
		"invites": plan.invites,
		"title": title,
	})
}

/// The request a payload sends after its first was taken, if any.
pub fn then_of(payload: &Value) -> Option<Request> {
	payload["then"].is_object().then(|| request_of(&payload["then"]))
}

/// A payload's request.
pub fn request_of(payload: &Value) -> Request {
	let method = match payload["method"].as_str() {
		Some("PATCH") => "PATCH",
		Some("DELETE") => "DELETE",
		_ => "POST",
	};
	Request { method, target: payload["target"].as_str().map(str::to_string), body: payload["body"].clone() }
}

/// The route a request goes to.
pub fn path_of(request: &Request) -> String {
	match &request.target {
		Some(target) => format!(
			"{}/{}",
			super::sync::EVENTS_PATH,
			url::form_urlencoded::byte_serialize(target.as_bytes()).collect::<String>()
		),
		None => super::sync::EVENTS_PATH.to_string(),
	}
}

#[cfg(test)]
mod tests {
	use super::*;
	use crate::calendar::parse_instant;

	fn at(text: &str) -> i64 {
		parse_instant(text).unwrap()
	}

	fn fields(start: &str, end: &str) -> Fields {
		Fields {
			title: " Planning ".into(),
			description: String::new(),
			location: "Room 4".into(),
			attendees: vec!["ana@example.com".into(), "not an address".into()],
			color: "#16a34a".into(),
			repeat: "none".into(),
			repeat_days: Vec::new(),
			time_zone: Some("Europe/Amsterdam".into()),
			starts_at: at(start),
			ends_at: at(end),
			mailbox_id: Some("mbx1".into()),
			from: Some("me@example.com".into()),
		}
	}

	fn series(repeat: &str) -> Event {
		let mut fields = fields("2026-01-05T08:00:00.000Z", "2026-01-05T08:30:00.000Z");
		fields.repeat = repeat.into();
		let mut event = local_event("evt_series_aaaaaaaaaaaaaaaaaaaa", &fields, "Europe/Amsterdam", None, None);
		event.mailbox_id = Some("mbx1".into());
		event
	}

	#[test]
	fn ids_are_ones_the_server_takes() {
		let id = new_event_id();
		assert!(is_client_id(&id), "{id}");
		assert!(!is_client_id("evt_short"));
		assert!(!is_client_id("ev_0123456789012345678901"));
		assert!(looks_like_address("a@b.co"));
		assert!(!looks_like_address("a@b"));
		assert!(!looks_like_address("a b@c.de"));
	}

	#[test]
	fn a_create_carries_its_id_and_invites_only_with_leave_to_send() {
		let change =
			Change::Create { id: None, fields: fields("2026-12-16T09:00:00.000Z", "2026-12-16T10:00:00.000Z") }
				.with_ids();
		let plan = plan(&change, None, Zone::UTC, true).unwrap();
		assert_eq!(plan.kind, CREATE);
		assert_eq!(plan.request.method, "POST");
		assert_eq!(plan.request.body["id"], json!(plan.entity));
		assert_eq!(plan.request.body["title"], json!("Planning"));
		assert_eq!(plan.request.body["attendees"], json!(["ana@example.com"]));
		assert_eq!(plan.request.body["mailboxId"], json!("mbx1"));
		assert!(plan.invites);
		let LocalWrite::Put(event) = &plan.local[0] else { panic!() };
		assert_eq!(event.id, plan.entity);

		// Without leave to send mail: the mailbox is kept (later updates are sent from it), the event is made
		// without its guests, and they are given to it by an edit without a sender, which invites nobody.
		let quiet = super::plan(&change, None, Zone::UTC, false).unwrap();
		assert!(!quiet.invites);
		assert_eq!(quiet.request.body["mailboxId"], json!("mbx1"));
		assert_eq!(quiet.request.body["attendees"], json!([]));
		assert!(quiet.request.body.get("from").is_none());
		let then = quiet.then.clone().expect("a second request");
		assert_eq!((then.method, then.target.as_deref()), ("PATCH", Some(plan.entity.as_str())));
		assert_eq!(then.body["attendees"], json!(["ana@example.com"]));
		assert!(
			then.body.get("from").is_none() && then.body.get("mailboxId").is_none() && then.body.get("id").is_none()
		);
		assert!(!invites_in(&quiet.request) && !invites_in(&then));
		assert!(invites_in(&plan.request));

		// No sender chosen: the same, even with leave to send.
		let mut unsent = change.clone();
		if let Change::Create { fields, .. } = &mut unsent {
			fields.from = None;
		}
		let unsent = super::plan(&unsent, None, Zone::UTC, true).unwrap();
		assert!(!unsent.invites && unsent.then.is_some());

		// No guests: one request, with the mailbox.
		let mut alone = change.clone();
		if let Change::Create { fields, .. } = &mut alone {
			fields.attendees.clear();
		}
		let alone = super::plan(&alone, None, Zone::UTC, true).unwrap();
		assert_eq!((alone.request.body["mailboxId"].clone(), alone.then.is_none()), (json!("mbx1"), true));

		// Invitations left out of a waiting create: the same two requests, from the payload.
		let left_out = without_invites(&payload(&plan, "Planning"));
		assert_eq!(left_out, payload(&quiet, "Planning"));
		assert_eq!(then_of(&left_out), quiet.then);
		assert!(replay_safe(&payload(&plan, "x")), "a create is known by its id");

		let mut empty = fields("2026-12-16T09:00:00.000Z", "2026-12-16T09:00:00.000Z");
		assert_eq!(
			super::plan(&Change::Create { id: None, fields: empty.clone() }, None, Zone::UTC, true),
			Err(PlanError::Invalid("The event must end after it starts"))
		);
		empty.ends_at += 1;
		empty.title = "  ".into();
		assert!(super::plan(&Change::Create { id: None, fields: empty }, None, Zone::UTC, true).is_err());
	}

	#[test]
	fn the_three_scopes_of_a_series() {
		let series = series("daily");
		let third = at("2026-01-07T08:00:00.000Z");
		let mut moved = fields("2026-01-07T09:00:00.000Z", "2026-01-07T09:30:00.000Z");
		moved.repeat = "daily".into();

		// All: the series moves by as much as the occurrence did.
		let all = Change::update(series.id.clone(), Some(third), Scope::All, moved.clone());
		let plan = super::plan(&all, Some(&series), Zone::UTC, false).unwrap();
		assert_eq!(plan.request.target.as_deref(), Some(series.id.as_str()));
		assert_eq!(plan.request.body["startsAt"], json!("2026-01-05T09:00:00.000Z"));
		assert!(plan.request.body.get("scope").is_none());

		// This and following: the series ends at the occurrence, a new one starts there.
		let following = Change::update(series.id.clone(), Some(third), Scope::Following, moved.clone());
		let plan = super::plan(&following, Some(&series), Zone::UTC, false).unwrap();
		assert_eq!(plan.kind, UPDATE);
		assert_eq!(plan.request.target, Some(occurrence_id(&series.id, third)));
		assert_eq!(plan.request.body["scope"], json!("following"));
		let new_id = plan.request.body["newId"].as_str().unwrap().to_string();
		assert!(is_client_id(&new_id));
		// Ids chosen once are the ones every plan of the change uses (the view's and the sync task's).
		let chosen = following.clone().with_ids();
		let once = super::plan(&chosen, Some(&series), Zone::UTC, false).unwrap();
		let again = super::plan(&chosen, Some(&series), Zone::UTC, false).unwrap();
		assert_eq!(once.request.body["newId"], again.request.body["newId"]);
		assert_ne!(once.request.body["newId"], json!(new_id));
		assert_eq!(chosen.clone().with_ids(), chosen, "chosen once");
		let [LocalWrite::Put(cut), LocalWrite::Put(split)] = plan.local.as_slice() else { panic!() };
		assert_eq!(cut.repeat_until, Some(third));
		assert_eq!((split.id.as_str(), split.starts_at), (new_id.as_str(), moved.starts_at));
		assert_eq!(held_ids(&plan.entity, &payload(&plan, "x")), vec![series.id.clone(), new_id]);

		// An edit of the whole series that invites is not known by an id: sent again, it would invite again.
		let mut inviting = moved.clone();
		inviting.from = Some("me@example.com".into());
		let whole =
			super::plan(&Change::update(series.id.clone(), None, Scope::All, inviting), Some(&series), Zone::UTC, true)
				.unwrap();
		assert!(whole.invites && !replay_safe(&payload(&whole, "x")));
		let quiet = without_invites(&payload(&whole, "x"));
		assert!(quiet["body"].get("from").is_none() && quiet["invites"] == json!(false) && replay_safe(&quiet));

		// Only this: the time leaves the series and becomes an event of its own.
		let only = Change::update(series.id.clone(), Some(third), Scope::Only, moved);
		let plan = super::plan(&only, Some(&series), Zone::UTC, false).unwrap();
		assert_eq!(plan.kind, OCCURRENCE);
		assert_eq!(plan.request.body["scope"], json!("occurrence"));
		assert_eq!(plan.request.body["repeat"], json!("none"));
		let [LocalWrite::Put(cut), LocalWrite::Put(single)] = plan.local.as_slice() else { panic!() };
		assert!(cut.is_excluded(third));
		assert_eq!(single.repeat, Repeat::None);

		// The first occurrence's "this and following" is the whole series.
		let first = Change::update(series.id.clone(), Some(series.starts_at), Scope::Following, Fields::of(&series));
		let plan = super::plan(&first, Some(&series), Zone::UTC, false).unwrap();
		assert_eq!(plan.request.target.as_deref(), Some(series.id.as_str()));

		// Deletes.
		let delete = |scope| Change::Delete { id: series.id.clone(), at: Some(third), scope };
		let plan = super::plan(&delete(Scope::Only), Some(&series), Zone::UTC, false).unwrap();
		assert_eq!(plan.request.body, json!({ "scope": "occurrence" }));
		let plan = super::plan(&delete(Scope::Following), Some(&series), Zone::UTC, false).unwrap();
		let [LocalWrite::Put(cut)] = plan.local.as_slice() else { panic!() };
		assert_eq!(cut.repeat_until, Some(third));
		let plan = super::plan(&delete(Scope::All), Some(&series), Zone::UTC, false).unwrap();
		assert_eq!(plan.local, vec![LocalWrite::Remove(series.id.clone())]);
		assert_eq!(path_of(&plan.request), format!("/api/calendar/events/{}", series.id));

		// An occurrence the series no longer has.
		let mut gone = series.clone();
		gone.excluded = vec![third];
		assert_eq!(super::plan(&delete(Scope::Only), Some(&gone), Zone::UTC, false), Err(PlanError::NoOccurrence));
		assert_eq!(super::plan(&delete(Scope::All), None, Zone::UTC, false), Err(PlanError::Gone));
	}

	#[test]
	fn monthly_series_keep_their_day_in_their_own_zone() {
		let amsterdam = Zone::parse(Some("Europe/Amsterdam"));
		// 23:30 UTC on the 30th is the 31st in Amsterdam.
		let late = at("2026-01-30T23:30:00.000Z");
		assert_eq!(anchor_day(amsterdam, late, None), 31);
		assert_eq!(anchor_day(Zone::UTC, late, None), 30);
		// Moved within the same date there: the anchor stays; to another date: that date's day.
		assert_eq!(anchor_day(amsterdam, late + 3_600_000 / 2, Some((late, Some(31)))), 31);
		assert_eq!(anchor_day(amsterdam, at("2026-02-02T10:00:00.000Z"), Some((late, Some(31)))), 2);
		let mut monthly = fields("2026-01-30T23:30:00.000Z", "2026-01-31T00:30:00.000Z");
		monthly.repeat = "monthly".into();
		let plan = plan(&Change::Create { id: None, fields: monthly }, None, Zone::UTC, false).unwrap();
		assert_eq!(plan.request.body["repeatAnchorDay"], json!(31));
	}

	#[test]
	fn refusals_and_answers() {
		let request = Request {
			method: "POST",
			target: None,
			body: json!({ "id": "evt_0123456789abcdef0123456789abcdef", "mailboxId": "m", "attendees": ["a@b.co"] }),
		};
		assert_eq!(
			refusal(409, r#"{"error":"x","code":"ID_TAKEN"}"#, &request),
			Refusal::IdTaken("evt_0123456789abcdef0123456789abcdef".into())
		);
		assert_eq!(refusal(404, r#"{"error":"x","code":"EVENT_NOT_FOUND"}"#, &request), Refusal::EventGone);
		assert_eq!(refusal(404, r#"{"error":"x","code":"OCCURRENCE_GONE"}"#, &request), Refusal::OccurrenceGone);
		assert_eq!(refusal(404, "", &request), Refusal::Unknown404);
		assert!(matches!(refusal(403, r#"{"error":"Sending invitations requires"}"#, &request), Refusal::Invites(_)));
		assert!(matches!(refusal(400, r#"{"error":"Invalid scope"}"#, &request), Refusal::Other(_)));
		// A 403 of a request that invites nobody is not about invitations.
		let alone = Request { body: json!({ "mailboxId": "m", "attendees": [] }), ..request.clone() };
		assert!(matches!(refusal(403, r#"{"error":"Forbidden"}"#, &alone), Refusal::Other(_)));
		let renamed = with_new_id(&request.body, "evt_0123456789abcdef0123456789abcdef", "evt_new");
		assert_eq!(renamed["id"], json!("evt_new"));

		let (changed, removed, replayed) = answer_rows(&json!({ "event": { "id": "a" }, "replayed": true }));
		assert_eq!((changed.len(), removed.len(), replayed), (1, 0, true));
		let (changed, removed, replayed) = answer_rows(&json!({ "ok": true, "changed": [], "removed": ["a"] }));
		assert_eq!((changed.len(), removed, replayed), (0, vec!["a".to_string()], false));
	}
}
