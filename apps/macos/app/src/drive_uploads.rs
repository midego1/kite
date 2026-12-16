//! Drive's uploads in the app (PLAN.md 7.3 and 7.4, D2): one [`Uploader`] per account, started with it and stopped
//! with it, so uploads go on while Mail or the Agenda is on screen and pick up where they were after a restart.
//!
//! The engine runs on a thread of its own (`kite_core::drive::upload`); its word reaches the UI thread through a
//! channel, and this module keeps what the views draw in the global [`DriveUploads`]: the transfers, and whether Kite
//! can be reached (the sync engine's status, which also wakes uploads that wait for the network). An upload that
//! lands tells Drive's sync task to read the place on screen again.

use std::sync::Arc;

use futures::StreamExt as _;
use gpui::{App, AsyncApp, Global, Task};
use kite_core::drive::api::DriveApi;
use kite_core::drive::upload::{Event, Pacing, Snapshot, Transfer, Uploader};
use kite_core::drive::{NAME, sync};

use crate::modules::ModuleHost;
use crate::shell::AppState;

/// What the views draw of the account's uploads.
#[derive(Default)]
pub struct DriveUploads {
	uploader: Option<Arc<Uploader>>,
	/// Drive's requests for this account, while its uploader runs (a sign-in with `drive:write`): what Save to Drive
	/// picks its folder with.
	api: Option<DriveApi>,
	/// As of the engine's last word.
	pub snapshot: Snapshot,
	/// Why Kite cannot be reached now (the sync engine's status), or None.
	pub offline: Option<String>,
}

impl Global for DriveUploads {}

/// The account's uploader, while it runs.
pub fn uploader(cx: &App) -> Option<Arc<Uploader>> {
	cx.try_global::<DriveUploads>()?.uploader.clone()
}

/// Drive's requests, while the account may write to Drive (its uploader runs).
pub fn api(cx: &App) -> Option<DriveApi> {
	cx.try_global::<DriveUploads>()?.api.clone()
}

/// Why Drive's writes wait for a connection, or None.
pub fn offline(cx: &App) -> Option<String> {
	cx.try_global::<DriveUploads>()?.offline.clone()
}

/// Takes the account's uploader away (signing out, or the engine starting again): the caller stops it off the UI
/// thread with [`Uploader::stop`], so nothing writes to the account's folder afterwards, even while a task started
/// before still holds it.
pub fn take(cx: &mut App) -> Option<Arc<Uploader>> {
	let uploads = cx.try_global::<DriveUploads>()?;
	uploads.uploader.as_ref()?;
	let uploads = cx.global_mut::<DriveUploads>();
	uploads.snapshot = Snapshot::default();
	uploads.api = None;
	uploads.uploader.take()
}

/// The sync engine's status changed: a way back to Kite wakes the uploads that wait for it.
pub fn set_offline(offline: Option<String>, cx: &mut App) {
	let back = offline.is_none() && cx.try_global::<DriveUploads>().is_some_and(|uploads| uploads.offline.is_some());
	if cx.try_global::<DriveUploads>().is_some_and(|uploads| uploads.offline == offline) {
		return;
	}
	cx.default_global::<DriveUploads>().offline = offline;
	if back && let Some(uploader) = uploader(cx) {
		uploader.wake();
	}
}

/// Adds what [`kite_core::drive::upload::plan`] made, off the UI thread; Err with words to show.
pub fn add(rows: Vec<Transfer>, cx: &mut App) -> Task<Result<usize, String>> {
	let Some(uploader) = uploader(cx) else {
		return Task::ready(Err("Uploads start once you are signed in.".into()));
	};
	cx.background_executor().spawn(async move { uploader.add(rows).map(|ids| ids.len()) })
}

/// Drive's work while the account runs (the module's `background`): its uploader, when this sign-in may write to
/// Drive. A previous one (the engine started again) is stopped first, so two never send the same file.
pub fn run(host: &ModuleHost, cx: &mut App) -> Task<()> {
	let Some(credentials) = host.credentials.clone() else { return Task::ready(()) };
	if !DriveApi::may_write(credentials.as_ref()) {
		return Task::ready(());
	}
	let api = DriveApi {
		origin: host.record.server.clone(),
		credentials,
		transport: cx.global::<AppState>().transport.clone(),
	};
	let previous = take(cx);
	let (database, host, requests) = (host.database.clone(), host.clone(), api.clone());
	cx.spawn(async move |cx: &mut AsyncApp| {
		let (sender, mut events) = futures::channel::mpsc::unbounded();
		let started = cx
			.background_executor()
			.spawn(async move {
				if let Some(previous) = previous {
					previous.stop();
				}
				Uploader::start(api, &database, Pacing::default(), move |event| {
					let _ = sender.unbounded_send(event);
				})
			})
			.await;
		let uploader = match started {
			Ok(uploader) => Arc::new(uploader),
			Err(error) => {
				eprintln!("kite-drive: the uploads could not start: {error}");
				return;
			}
		};
		cx.update(|cx| {
			let uploads = cx.default_global::<DriveUploads>();
			uploads.snapshot = uploader.snapshot();
			uploads.uploader = Some(uploader.clone());
			uploads.api = Some(requests);
		});
		// The global holds the uploader; this task only listens. Several words at once are one redraw.
		drop(uploader);
		while let Some(first) = events.next().await {
			let mut landed = matches!(first, Event::Uploaded { .. });
			while let Ok(more) = events.try_recv() {
				landed |= matches!(more, Event::Uploaded { .. });
			}
			let going = cx.update(|cx| {
				let Some(uploader) = self::uploader(cx) else { return false };
				cx.global_mut::<DriveUploads>().snapshot = uploader.snapshot();
				if landed {
					host.send(NAME, sync::refresh());
				}
				true
			});
			if !going {
				break;
			}
		}
	})
}
