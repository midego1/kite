//! The realtime socket (B3, PLAN.md 7.2 and decision 22): a WebSocket to the account's hub at `/api/realtime`,
//! signed in with the app token as a Bearer. It carries no data, only word that something changed, which it passes
//! to the sync engine as commands:
//! - `module_changed` for a module the app syncs (the calendar, Drive): that module's task checks it now;
//! - `new_message`, with the id of the message delivered: mail's changes are read now and the message is told once it
//!   is here ([`SyncCommand::NewMessage`]), as the web tells exactly the messages this word announces;
//! - `agent_draft`, and `revision` when the hub says the mail changed (its 15-second watch while an app is
//!   connected): mail's changes are read now ([`SyncCommand::MailChanged`]);
//! - whether it is open ([`SyncCommand::Live`]): while it is, mail is not polled at all (PLAN.md 2.3, step 4), and
//!   when it opens the engine reads mail's changes once, since nothing was announced while it was closed; each module
//!   task is told the same (`{"live": true}`), so it can poll less.
//!
//! It runs on a thread of its own and keeps trying: a lost connection is made again after 2 s, doubling to 5
//! minutes. Every 25 s it sends the hub's keep-alive `ping` (answered `pong`); 70 s without a word from the hub
//! counts as a lost connection. A refused token is refreshed once, as for any request, but not again on the next
//! tries while the hub keeps refusing the refreshed one (only a token renewed elsewhere is tried, so a hub that
//! refuses every token does not spend a refresh each time); a sign-in that is over stops it (the engine says so to
//! the account).

use std::io::{ErrorKind, Read, Write};
use std::net::{TcpStream, ToSocketAddrs};
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::Sender;
use std::thread::JoinHandle;
use std::time::{Duration, Instant};

use serde_json::{Value, json};
use tungstenite::client::IntoClientRequest;
use tungstenite::handshake::HandshakeError;
use tungstenite::http::HeaderValue;
use tungstenite::{Message, WebSocket};

use crate::account::{AuthError, Credentials};
use crate::sync::SyncCommand;

const PATH: &str = "/api/realtime";
const KEEP_ALIVE: Duration = Duration::from_secs(25);
const SILENCE: Duration = Duration::from_secs(70);
const CONNECT_TIMEOUT: Duration = Duration::from_secs(10);
/// How often a quiet socket looks at the stop flag.
const TICK: Duration = Duration::from_millis(500);
const FIRST_RETRY: Duration = Duration::from_secs(2);
const MAX_RETRY: Duration = Duration::from_secs(300);

/// The modules the socket tells about, by the hub's `moduleId`.
const MODULES: [&str; 2] = [crate::calendar::NAME, crate::drive::NAME];

/// The running socket; dropping it (or [`Realtime::stop`]) ends it.
pub struct Realtime {
	stop: Arc<AtomicBool>,
	thread: Option<JoinHandle<()>>,
}

impl Realtime {
	/// Starts the socket for the server at `origin` (`https://mail.example.com`; `http` for a test server).
	pub fn spawn(
		origin: &str,
		credentials: Arc<dyn Credentials>,
		commands: Sender<SyncCommand>,
	) -> std::io::Result<Realtime> {
		let url = socket_url(origin)
			.ok_or_else(|| std::io::Error::new(ErrorKind::InvalidInput, format!("no socket for {origin}")))?;
		let stop = Arc::new(AtomicBool::new(false));
		let flag = stop.clone();
		let thread = std::thread::Builder::new()
			.name("kite-realtime".into())
			.spawn(move || run(&url, &*credentials, &commands, &flag))?;
		Ok(Realtime { stop, thread: Some(thread) })
	}

	/// Ends the socket and waits for its thread (at most a connection attempt).
	pub fn stop(mut self) {
		self.stop.store(true, Ordering::Relaxed);
		if let Some(thread) = self.thread.take() {
			let _ = thread.join();
		}
	}
}

impl Drop for Realtime {
	fn drop(&mut self) {
		self.stop.store(true, Ordering::Relaxed);
	}
}

/// `wss://host/api/realtime` for `https://host` (`ws://` for `http://`).
pub fn socket_url(origin: &str) -> Option<String> {
	let origin = origin.trim_end_matches('/');
	if let Some(rest) = origin.strip_prefix("https://") {
		Some(format!("wss://{rest}{PATH}"))
	} else {
		origin.strip_prefix("http://").map(|rest| format!("ws://{rest}{PATH}"))
	}
}

/// What a message from the hub asks of the engine.
pub fn commands_for(text: &str) -> Vec<SyncCommand> {
	let Ok(message) = serde_json::from_str::<Value>(text) else { return Vec::new() };
	match message["type"].as_str() {
		Some("module_changed") => MODULES
			.iter()
			.find(|module| message["moduleId"].as_str() == Some(**module))
			.map(|module| vec![SyncCommand::Domain { domain: module, command: json!({ "refresh": true }) }])
			.unwrap_or_default(),
		Some("new_message") => match message["messageId"].as_str() {
			Some(id) if !id.is_empty() => vec![SyncCommand::NewMessage(id.to_string())],
			_ => vec![SyncCommand::MailChanged],
		},
		Some("agent_draft") => vec![SyncCommand::MailChanged],
		Some("revision") if message["changed"].as_bool() == Some(true) => vec![SyncCommand::MailChanged],
		_ => Vec::new(),
	}
}

/// Tells mail and every module task whether the socket is open.
fn tell_live(commands: &Sender<SyncCommand>, live: bool) {
	let _ = commands.send(SyncCommand::Live(live));
	for module in MODULES {
		let _ = commands.send(SyncCommand::Domain { domain: module, command: json!({ "live": live }) });
	}
}

/// Why a connection ended.
enum End {
	/// Try again after the usual wait (the socket was open for a while: start the wait over).
	Lost { was_open: bool },
	/// The sign-in is over, or the engine is gone.
	Stop,
}

fn run(url: &str, credentials: &dyn Credentials, commands: &Sender<SyncCommand>, stop: &AtomicBool) {
	let mut retry = FIRST_RETRY;
	let mut connected_before = false;
	let mut refused = None;
	while !stop.load(Ordering::Relaxed) {
		match session(url, credentials, commands, stop, connected_before, &mut refused) {
			End::Stop => break,
			End::Lost { was_open } => {
				if was_open {
					connected_before = true;
					retry = FIRST_RETRY;
				}
			}
		}
		let until = Instant::now() + retry;
		while Instant::now() < until && !stop.load(Ordering::Relaxed) {
			std::thread::sleep(TICK);
		}
		retry = (retry * 2).min(MAX_RETRY);
	}
}

/// One connection, from the handshake to its end.
fn session(
	url: &str,
	credentials: &dyn Credentials,
	commands: &Sender<SyncCommand>,
	stop: &AtomicBool,
	connected_before: bool,
	refused: &mut Option<String>,
) -> End {
	let mut socket = match connect(url, credentials, refused) {
		Ok(socket) => socket,
		Err(Connect::SignedOut) => return End::Stop,
		Err(Connect::Failed(detail)) => {
			eprintln!("kite-realtime: {detail}");
			return End::Lost { was_open: false };
		}
	};
	tell_live(commands, true);
	if connected_before {
		// Whatever changed while it was closed was not announced.
		for module in MODULES {
			let _ = commands.send(SyncCommand::Domain { domain: module, command: json!({ "refresh": true }) });
		}
	}
	let end = listen(&mut socket, commands, stop);
	tell_live(commands, false);
	let _ = socket.close(None);
	end
}

fn listen(socket: &mut WebSocket<impl Read + Write>, commands: &Sender<SyncCommand>, stop: &AtomicBool) -> End {
	let mut heard = Instant::now();
	let mut pinged = Instant::now();
	while !stop.load(Ordering::Relaxed) {
		if pinged.elapsed() >= KEEP_ALIVE {
			if socket.send(Message::text("ping")).is_err() {
				return End::Lost { was_open: true };
			}
			pinged = Instant::now();
		}
		if heard.elapsed() >= SILENCE {
			eprintln!("kite-realtime: no word from the hub for {} s", SILENCE.as_secs());
			return End::Lost { was_open: true };
		}
		match socket.read() {
			Ok(Message::Text(text)) => {
				heard = Instant::now();
				for command in commands_for(text.as_str()) {
					if commands.send(command).is_err() {
						return End::Stop;
					}
				}
			}
			Ok(Message::Close(_)) => return End::Lost { was_open: true },
			Ok(_) => heard = Instant::now(),
			Err(tungstenite::Error::Io(error))
				if matches!(error.kind(), ErrorKind::WouldBlock | ErrorKind::TimedOut | ErrorKind::Interrupted) => {}
			Err(error) => {
				eprintln!("kite-realtime: {error}");
				return End::Lost { was_open: true };
			}
		}
	}
	End::Stop
}

enum Connect {
	SignedOut,
	Failed(String),
}

type Socket = WebSocket<tungstenite::stream::MaybeTlsStream<TcpStream>>;

/// Connects and signs in. A refused token is refreshed once; `refused` holds a refreshed token the hub refused as
/// well, which is not refreshed again on the next tries (only a token renewed meanwhile, by a request of the
/// engine's, is).
fn connect(url: &str, credentials: &dyn Credentials, refused: &mut Option<String>) -> Result<Socket, Connect> {
	let auth = |error: AuthError| match error {
		AuthError::SignedOut(_) => Connect::SignedOut,
		other => Connect::Failed(other.to_string()),
	};
	let mut token = credentials.access_token().map_err(auth)?;
	let may_refresh = refused.as_deref() != Some(token.as_str());
	for attempt in 0..2 {
		match handshake(url, &token) {
			Ok(socket) => {
				*refused = None;
				return Ok(socket);
			}
			Err(Handshake::Refused(401)) if attempt == 0 && may_refresh => {
				token = credentials.refresh_after_rejection(&token).map_err(auth)?;
			}
			Err(Handshake::Refused(401)) => {
				*refused = Some(token);
				return Err(Connect::Failed("the hub refused the token".into()));
			}
			Err(Handshake::Refused(status)) => return Err(Connect::Failed(format!("the hub answered {status}"))),
			Err(Handshake::Failed(detail)) => return Err(Connect::Failed(detail)),
		}
	}
	Err(Connect::Failed("the hub refused the token".into()))
}

enum Handshake {
	Refused(u16),
	Failed(String),
}

fn handshake(url: &str, token: &str) -> Result<Socket, Handshake> {
	let failed = |detail: String| Handshake::Failed(detail);
	let mut request = url.into_client_request().map_err(|error| failed(error.to_string()))?;
	let bearer = HeaderValue::from_str(&format!("Bearer {token}")).map_err(|error| failed(error.to_string()))?;
	request.headers_mut().insert("Authorization", bearer);
	let host = request.uri().host().unwrap_or_default().trim_start_matches('[').trim_end_matches(']').to_string();
	let port = request.uri().port_u16().unwrap_or(if request.uri().scheme_str() == Some("wss") { 443 } else { 80 });
	let addresses: Vec<_> =
		(host.as_str(), port).to_socket_addrs().map_err(|error| failed(error.to_string()))?.collect();
	let stream = addresses
		.iter()
		.find_map(|address| TcpStream::connect_timeout(address, CONNECT_TIMEOUT).ok())
		.ok_or_else(|| failed(format!("could not reach {host}:{port}")))?;
	stream.set_nodelay(true).ok();
	stream.set_read_timeout(Some(CONNECT_TIMEOUT)).map_err(|error| failed(error.to_string()))?;
	stream.set_write_timeout(Some(CONNECT_TIMEOUT)).map_err(|error| failed(error.to_string()))?;
	// The same socket, to shorten the read timeout once the handshake is done (TLS wraps the original).
	let handle = stream.try_clone().map_err(|error| failed(error.to_string()))?;
	match tungstenite::client_tls_with_config(request, stream, None, None) {
		Ok((socket, _)) => {
			handle.set_read_timeout(Some(TICK)).map_err(|error| failed(error.to_string()))?;
			Ok(socket)
		}
		Err(HandshakeError::Failure(tungstenite::Error::Http(response))) => {
			Err(Handshake::Refused(response.status().as_u16()))
		}
		Err(error) => Err(failed(error.to_string())),
	}
}

#[cfg(test)]
mod tests {
	use super::*;
	use std::net::TcpListener;
	use std::sync::Mutex;
	use std::sync::mpsc;

	struct Tokens(Mutex<Vec<String>>);

	impl Credentials for Tokens {
		fn access_token(&self) -> Result<String, AuthError> {
			Ok(self.0.lock().unwrap()[0].clone())
		}
		fn refresh_after_rejection(&self, _: &str) -> Result<String, AuthError> {
			let mut tokens = self.0.lock().unwrap();
			if tokens.len() > 1 {
				tokens.remove(0);
			}
			Ok(tokens[0].clone())
		}
		fn scopes(&self) -> Vec<String> {
			Vec::new()
		}
	}

	/// A hub that refuses every token: the first try refreshes it once, later tries with the same token do not.
	#[test]
	fn a_refused_token_is_refreshed_once_not_on_every_try() {
		let listener = TcpListener::bind("127.0.0.1:0").unwrap();
		let port = listener.local_addr().unwrap().port();
		let hub = std::thread::spawn(move || {
			for stream in listener.incoming().take(4) {
				let callback = |_: &tungstenite::handshake::server::Request,
				                _: tungstenite::handshake::server::Response| {
					Err(tungstenite::http::Response::builder().status(401).body(None).unwrap())
				};
				let _ = tungstenite::accept_hdr(stream.unwrap(), callback);
			}
		});
		struct Counting(Mutex<(String, usize)>);
		impl Credentials for Counting {
			fn access_token(&self) -> Result<String, AuthError> {
				Ok(self.0.lock().unwrap().0.clone())
			}
			fn refresh_after_rejection(&self, _: &str) -> Result<String, AuthError> {
				let mut state = self.0.lock().unwrap();
				state.1 += 1;
				state.0 = format!("token-{}", state.1);
				Ok(state.0.clone())
			}
			fn scopes(&self) -> Vec<String> {
				Vec::new()
			}
		}
		let credentials = Counting(Mutex::new(("first".into(), 0)));
		let url = format!("ws://127.0.0.1:{port}{PATH}");
		let mut refused = None;
		for _ in 0..3 {
			assert!(connect(&url, &credentials, &mut refused).is_err());
		}
		assert_eq!(credentials.0.lock().unwrap().1, 1, "one refresh for three refused tries");
		assert_eq!(refused.as_deref(), Some("token-1"));
		hub.join().unwrap();
	}

	#[test]
	fn hub_messages_become_engine_commands() {
		assert_eq!(socket_url("https://kite.example/").as_deref(), Some("wss://kite.example/api/realtime"));
		assert_eq!(socket_url("http://127.0.0.1:8787").as_deref(), Some("ws://127.0.0.1:8787/api/realtime"));
		assert_eq!(socket_url("ftp://x"), None);
		let calendar = SyncCommand::Domain { domain: crate::calendar::NAME, command: json!({ "refresh": true }) };
		assert_eq!(commands_for(r#"{"type":"module_changed","moduleId":"calendar"}"#), vec![calendar]);
		let drive = SyncCommand::Domain { domain: crate::drive::NAME, command: json!({ "refresh": true }) };
		assert_eq!(commands_for(r#"{"type":"module_changed","moduleId":"drive"}"#), vec![drive]);
		assert!(commands_for(r#"{"type":"module_changed","moduleId":"finance"}"#).is_empty());
		assert_eq!(
			commands_for(r#"{"type":"new_message","messageId":"msg-1","mailboxId":"m","subject":"Hi"}"#),
			vec![SyncCommand::NewMessage("msg-1".into())]
		);
		assert_eq!(commands_for(r#"{"type":"new_message","mailboxId":"m"}"#), vec![SyncCommand::MailChanged]);
		assert_eq!(commands_for(r#"{"type":"agent_draft","mailboxId":"m"}"#), vec![SyncCommand::MailChanged]);
		assert_eq!(
			commands_for(r#"{"type":"revision","revision":"r","changed":true}"#),
			vec![SyncCommand::MailChanged]
		);
		assert!(commands_for(r#"{"type":"revision","revision":"r","changed":false}"#).is_empty());
		assert!(commands_for("pong").is_empty());
	}

	/// A hub on a local port: refuses the first token with a 401, then takes the refreshed one, sends a calendar
	/// change and answers the keep-alive.
	#[test]
	fn the_socket_signs_in_again_and_passes_changes_on() {
		let listener = TcpListener::bind("127.0.0.1:0").unwrap();
		let port = listener.local_addr().unwrap().port();
		let hub = std::thread::spawn(move || {
			let mut seen = Vec::new();
			for stream in listener.incoming().take(2) {
				let stream = stream.unwrap();
				let mut authorization = String::new();
				let callback = |request: &tungstenite::handshake::server::Request,
				                response: tungstenite::handshake::server::Response| {
					authorization =
						request.headers().get("Authorization").and_then(|v| v.to_str().ok()).unwrap_or("").to_string();
					if authorization == "Bearer old" {
						let refused = tungstenite::http::Response::builder().status(401).body(None).unwrap();
						return Err(refused);
					}
					Ok(response)
				};
				match tungstenite::accept_hdr(stream, callback) {
					Ok(mut socket) => {
						seen.push(authorization.clone());
						socket.send(Message::text(r#"{"type":"module_changed","moduleId":"calendar"}"#)).unwrap();
						socket.send(Message::text(r#"{"type":"agent_draft","mailboxId":"m","draftId":"d"}"#)).unwrap();
						socket.close(None).ok();
						while socket.read().is_ok() {}
					}
					Err(_) => seen.push(authorization.clone()),
				}
			}
			seen
		});
		let (sender, receiver) = mpsc::channel();
		let credentials = Arc::new(Tokens(Mutex::new(vec!["old".into(), "new".into()])));
		let realtime = Realtime::spawn(&format!("http://127.0.0.1:{port}"), credentials, sender).unwrap();
		// Mail and each module hear that the socket opened and closed; the calendar's own change, and the assistant's
		// draft for mail, too.
		let (mut mail, mut calendar, mut drive) = (Vec::new(), Vec::new(), Vec::new());
		while mail.len() < 3 || calendar.len() < 3 || drive.len() < 2 {
			match receiver.recv_timeout(Duration::from_secs(10)).expect("a command") {
				SyncCommand::Domain { domain: "drive", command } => drive.push(command),
				SyncCommand::Domain { domain: "calendar", command } => calendar.push(command),
				command => mail.push(command),
			}
		}
		realtime.stop();
		assert_eq!(mail, [SyncCommand::Live(true), SyncCommand::MailChanged, SyncCommand::Live(false)]);
		assert_eq!(drive, vec![json!({ "live": true }), json!({ "live": false })]);
		assert_eq!(calendar, vec![json!({ "live": true }), json!({ "refresh": true }), json!({ "live": false })]);
		assert_eq!(hub.join().unwrap(), vec!["Bearer old".to_string(), "Bearer new".to_string()]);
	}

	/// The hub drops the socket after new mail; it comes back by itself after [`FIRST_RETRY`], and mail hears it close
	/// and open again (the engine reads mail's changes when it opens, so whatever came in between is not missed).
	#[test]
	fn a_dropped_socket_comes_back_and_says_so() {
		let listener = TcpListener::bind("127.0.0.1:0").unwrap();
		let port = listener.local_addr().unwrap().port();
		let hub = std::thread::spawn(move || {
			for (round, stream) in listener.incoming().take(2).enumerate() {
				let mut socket = tungstenite::accept(stream.unwrap()).unwrap();
				let word = if round == 0 {
					r#"{"type":"new_message","mailboxId":"m"}"#
				} else {
					r#"{"type":"revision","revision":"r2","changed":true}"#
				};
				socket.send(Message::text(word)).unwrap();
				if round == 0 {
					// Dropped without a close: the client finds the connection gone.
					drop(socket);
				} else {
					socket.close(None).ok();
					while socket.read().is_ok() {}
				}
			}
		});
		let (sender, receiver) = mpsc::channel();
		let credentials = Arc::new(Tokens(Mutex::new(vec!["t".into()])));
		let realtime = Realtime::spawn(&format!("http://127.0.0.1:{port}"), credentials, sender).unwrap();
		let mut mail = Vec::new();
		let mut refreshed = 0;
		while mail.len() < 6 {
			match receiver.recv_timeout(Duration::from_secs(10)).expect("a command") {
				SyncCommand::Domain { command, .. } => refreshed += usize::from(command == json!({ "refresh": true })),
				command => mail.push(command),
			}
		}
		realtime.stop();
		hub.join().unwrap();
		assert_eq!(
			mail,
			[
				SyncCommand::Live(true),
				SyncCommand::MailChanged,
				SyncCommand::Live(false),
				SyncCommand::Live(true),
				SyncCommand::MailChanged,
				SyncCommand::Live(false),
			]
		);
		assert_eq!(refreshed, MODULES.len(), "each module checks once on coming back, not on the first open");
	}

	/// A revoked sign-in: the hub refuses the token and so does the sign-in's refresh. The socket gives up for good
	/// and never says it is open, so mail goes on polling and the engine's own request reports the sign-out.
	#[test]
	fn a_revoked_sign_in_stops_the_socket() {
		let listener = TcpListener::bind("127.0.0.1:0").unwrap();
		let port = listener.local_addr().unwrap().port();
		let hub = std::thread::spawn(move || {
			let stream = listener.incoming().next().unwrap().unwrap();
			let callback = |_: &tungstenite::handshake::server::Request,
			                _: tungstenite::handshake::server::Response| {
				Err(tungstenite::http::Response::builder().status(401).body(None).unwrap())
			};
			let _ = tungstenite::accept_hdr(stream, callback);
		});
		struct Revoked;
		impl Credentials for Revoked {
			fn access_token(&self) -> Result<String, AuthError> {
				Ok("revoked".into())
			}
			fn refresh_after_rejection(&self, _: &str) -> Result<String, AuthError> {
				Err(AuthError::SignedOut("the grant was revoked".into()))
			}
			fn scopes(&self) -> Vec<String> {
				Vec::new()
			}
		}
		let (sender, receiver) = mpsc::channel();
		let realtime = Realtime::spawn(&format!("http://127.0.0.1:{port}"), Arc::new(Revoked), sender).unwrap();
		hub.join().unwrap();
		let started = Instant::now();
		while !realtime.thread.as_ref().unwrap().is_finished() {
			assert!(started.elapsed() < Duration::from_secs(10), "the socket kept trying a revoked sign-in");
			std::thread::sleep(Duration::from_millis(20));
		}
		assert!(receiver.try_iter().next().is_none(), "nothing said: it never opened");
		realtime.stop();
	}
}
