//! The Agenda's "change on another device" budget (PLAN.md 7.6, ≤ 2 s from the server saving to the change on
//! screen), headless: the realtime word (`module_changed`) handed to the Agenda's own sync task, which reads the
//! change log from a server in this process, writes the change, and the week on screen read from the cache and laid
//! out again, as the view does first once told. The network is in-process, so a real link's time is not in it; what is
//! measured is the app's own part of the path, on the seeded calendar.

use std::path::Path;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};

use kite_core::account::StaticCredentials;
use kite_core::calendar::layout::{self, Period, View};
use kite_core::calendar::screen::Screen;
use kite_core::calendar::store::{self, Held};
use kite_core::calendar::sync::{self as calendar_sync, CHANGES_PATH, CalendarSync};
use kite_core::calendar::{self, Zone};
use kite_core::http::{HttpError, Method, Request, Response, Transport};
use kite_core::jmap::{CORE, JmapClient, KITE_APP, MAIL, Session};
use kite_core::outbox::Outbox;
use kite_core::store::Store;
use kite_core::sync::{DomainContext, DomainSync, Notify};
use kite_core::timing::{Metric, Span, TimingLog};
use serde_json::{Value, json};

const ORIGIN: &str = "https://bench.kite.example";
/// The event the "other device" changes: one of its own, so the seeded rows stay as they were.
const EVENT_ID: &str = "evt_benchremote0000000001";

/// The server's side: the change log holds one changed event, under a state that moves on with every change.
struct Server {
	row: Mutex<Value>,
	state: AtomicU64,
}

impl Transport for Server {
	fn send(&self, request: Request) -> Result<Response, HttpError> {
		let changes = format!("{ORIGIN}{CHANGES_PATH}");
		if request.method != Method::Get || !request.url.starts_with(&changes) {
			return Ok(answer(404, json!({ "error": "not here" })));
		}
		let row = self.row.lock().unwrap_or_else(std::sync::PoisonError::into_inner).clone();
		let state = self.state.load(Ordering::SeqCst);
		Ok(answer(200, json!({ "changed": [row], "removed": [], "state": format!("bench-{state}"), "hasMore": false })))
	}
}

fn answer(status: u16, body: Value) -> Response {
	Response {
		status,
		headers: vec![("content-type".into(), "application/json".into())],
		body: serde_json::to_vec(&body).unwrap_or_default(),
	}
}

fn session() -> Session {
	Session::parse(&json!({
		"capabilities": {
			CORE: { "maxCallsInRequest": 32, "maxObjectsInGet": 200 },
			MAIL: {},
			KITE_APP: { "modules": [calendar::NAME] },
		},
		"accounts": { "u1": { "name": "bench@kite.example", "isPersonal": true, "isReadOnly": false } },
		"primaryAccounts": { MAIL: "u1" },
		"username": "bench@kite.example",
		"apiUrl": format!("{ORIGIN}/jmap/api"),
		"downloadUrl": format!("{ORIGIN}/jmap/download/{{accountId}}/{{blobId}}/{{name}}?type={{type}}"),
		"uploadUrl": format!("{ORIGIN}/jmap/upload/{{accountId}}"),
		"state": "s1",
	}))
	.expect("the bench session")
}

/// The event as the other device saved it: today at noon, in a title that names the round.
fn row(round: usize, zone: Zone, now_ms: i64) -> Value {
	let today = layout::date_of(zone, now_ms);
	let starts_at = layout::day_start(zone, today) + 12 * 3_600_000 + round as i64 * 60_000;
	json!({
		"id": EVENT_ID,
		"mailboxId": null,
		"title": format!("Moved on another Mac {round}"),
		"description": "",
		"location": "",
		"attendees": "[]",
		"color": "#2563eb",
		"repeat": "none",
		"repeatDays": "[]",
		"repeatAnchorDay": null,
		"repeatUntil": null,
		"excludedOccurrences": "[]",
		"timeZone": zone.name(),
		"startsAt": calendar_sync::iso(starts_at),
		"endsAt": calendar_sync::iso(starts_at + 3_600_000),
		"status": "confirmed",
		"organizer": null,
		"updatedAt": calendar_sync::iso(now_ms),
	})
}

/// Records `calendar_remote_change` for `5 × rounds` changes, then takes the event out again and puts the cache's
/// own sync state back.
pub fn measure(path: &Path, rounds: usize, log: &TimingLog) {
	let store = Store::open(path, false).expect("open for writing");
	let zone = Zone::system();
	let now_ms = kite_core::dates::now() * 1000;
	let directory = path.with_file_name(format!("kite-bench-remote-{}", std::process::id()));
	let _ = std::fs::remove_dir_all(&directory);
	std::fs::create_dir_all(&directory).expect("a directory for the outbox");
	let outbox = Outbox::open(&directory.join("outbox.sqlite")).expect("outbox");
	let before = store::held(&store.conn).expect("held");
	let (from, to) = calendar_sync::window(now_ms);
	let held = Held { state: Some("bench-0".into()), from, to, extra: Vec::new(), read_at: now_ms };
	store::save_held(&store.conn, &held).expect("save held");
	let server = Arc::new(Server { row: Mutex::new(row(0, zone, now_ms)), state: AtomicU64::new(0) });
	let client = JmapClient::with_session(server.clone(), Arc::new(StaticCredentials("bench".into())), session());
	let notify: Notify = Arc::new(|_| {});
	let mut task = CalendarSync::default();
	let context = |now: i64| DomainContext {
		client: Some(&client),
		db: &store.conn,
		outbox: &outbox,
		notify: &notify,
		paused: false,
		due: false,
		now,
	};
	task.start(&mut context(now_ms / 1000)).expect("start");
	let period = Period::new(View::Week, layout::date_of(zone, now_ms));
	for round in 1..=5 * rounds {
		// The other device saves: the log moves on.
		*server.row.lock().unwrap_or_else(std::sync::PoisonError::into_inner) = row(round, zone, now_ms);
		server.state.store(round as u64, Ordering::SeqCst);
		let span = Span::begin();
		let mut ctx = context(kite_core::dates::now());
		task.handle(json!({ "refresh": true }), &mut ctx).expect("refresh");
		let mut steps = 0;
		while task.step(&mut ctx).expect("step") {
			steps += 1;
			assert!(steps < 20, "the Agenda's sync kept working");
		}
		let sync_ms = span.elapsed_ms();
		let (start, end) = period.range(zone);
		let events = Arc::new(store::events_in_range(&store.conn, start, end).expect("events"));
		let built = Screen::build(events, zone, period);
		let shown = built.occurrences.iter().any(|occurrence| {
			let event = built.event(occurrence);
			event.id == EVENT_ID && event.title.ends_with(&format!(" {round}"))
		});
		let elapsed = span.elapsed_ms();
		assert!(shown, "the change from the other device is not on screen");
		log.record(
			Metric::CalendarRemoteChange,
			elapsed,
			&format!("kind=headless;transport=in-process;sync_ms={sync_ms:.1};steps={steps}"),
		);
	}
	let transaction = store.conn.unchecked_transaction().expect("transaction");
	calendar_sync::apply_changes(&transaction, &[], &[EVENT_ID.to_string()]).expect("remove");
	match &before {
		Some(held) => store::save_held(&transaction, held).expect("held back"),
		None => {
			transaction.execute("DELETE FROM sync_state WHERE name = 'calendar'", []).ok();
		}
	}
	transaction.commit().expect("commit");
	store.checkpoint().ok();
	drop(outbox);
	let _ = std::fs::remove_dir_all(&directory);
}
