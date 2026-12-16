//! HTTP for sign-in and sync (PLAN.md, section 2). Everything that talks to a Kite server goes through the
//! [`Transport`] trait, so the OAuth flow, the JMAP client and the sync engine are tested on Linux against a fake
//! server ([`FakeTransport`] in the tests), and the app uses [`UreqTransport`]: blocking, on the sync engine's own
//! thread, never on the UI thread, with the system's TLS (Security.framework on macOS) and its trusted roots.

use std::sync::Arc;
use std::time::Duration;

/// An HTTP request. Bodies are bytes; JSON and forms are built by the callers.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Request {
	pub method: Method,
	pub url: String,
	pub headers: Vec<(String, String)>,
	pub body: Option<Vec<u8>>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Method {
	Get,
	Post,
	Put,
	Patch,
	Delete,
}

impl Method {
	pub fn as_str(self) -> &'static str {
		match self {
			Method::Get => "GET",
			Method::Post => "POST",
			Method::Put => "PUT",
			Method::Patch => "PATCH",
			Method::Delete => "DELETE",
		}
	}
}

impl Request {
	pub fn get(url: impl Into<String>) -> Request {
		Request { method: Method::Get, url: url.into(), headers: Vec::new(), body: None }
	}

	pub fn post(url: impl Into<String>, content_type: &str, body: Vec<u8>) -> Request {
		Request {
			method: Method::Post,
			url: url.into(),
			headers: vec![("Content-Type".into(), content_type.into())],
			body: Some(body),
		}
	}

	/// A JSON body.
	pub fn post_json(url: impl Into<String>, body: &serde_json::Value) -> Request {
		Request::post(url, "application/json", body.to_string().into_bytes())
	}

	/// Any method, with an optional JSON body.
	pub fn json(method: Method, url: impl Into<String>, body: Option<&serde_json::Value>) -> Request {
		let mut request = Request { method, url: url.into(), headers: Vec::new(), body: None };
		if let Some(body) = body {
			request.headers.push(("Content-Type".into(), "application/json".into()));
			request.body = Some(body.to_string().into_bytes());
		}
		request.header("Accept", "application/json")
	}

	/// An `application/x-www-form-urlencoded` body.
	pub fn post_form(url: impl Into<String>, fields: &[(&str, &str)]) -> Request {
		let body = url::form_urlencoded::Serializer::new(String::new()).extend_pairs(fields).finish();
		Request::post(url, "application/x-www-form-urlencoded", body.into_bytes())
	}

	pub fn header(mut self, name: &str, value: impl Into<String>) -> Request {
		self.headers.push((name.into(), value.into()));
		self
	}

	pub fn bearer(self, token: &str) -> Request {
		self.header("Authorization", format!("Bearer {token}"))
	}
}

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Response {
	pub status: u16,
	/// Header names in lower case.
	pub headers: Vec<(String, String)>,
	pub body: Vec<u8>,
}

impl Response {
	pub fn header(&self, name: &str) -> Option<&str> {
		let name = name.to_ascii_lowercase();
		self.headers.iter().find(|(key, _)| *key == name).map(|(_, value)| value.as_str())
	}

	pub fn is_success(&self) -> bool {
		(200..300).contains(&self.status)
	}

	pub fn json(&self) -> Result<serde_json::Value, HttpError> {
		serde_json::from_slice(&self.body).map_err(|error| HttpError::Body(error.to_string()))
	}

	/// The body as text, cut to `max` characters, for error messages.
	pub fn text_excerpt(&self, max: usize) -> String {
		String::from_utf8_lossy(&self.body).chars().take(max).collect()
	}
}

/// Why a request got no answer at all. An answer with an error status is a [`Response`].
///
/// `Network`, `Tls` and `InvalidUrl` mean the request never left the Mac; `Dropped`, `Timeout` and `Body` mean it
/// may have reached the server (what a retry that is not safe to repeat must know).
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum HttpError {
	/// No connection was made: offline, the name does not resolve, the server refused or could not be reached in
	/// time. Nothing was sent.
	Network(String),
	/// The connection was made and then lost before the answer (reset, closed, an answer that was not HTTP): the
	/// request may have reached the server.
	Dropped(String),
	/// The TLS handshake failed (an untrusted or expired certificate).
	Tls(String),
	/// The body was not what it should be (not JSON).
	Body(String),
	/// The body was larger than the app reads (the limit in bytes): ask for less.
	TooLarge(u64),
	/// The answer did not come within the time limit (a slow link, or too much asked at once).
	Timeout(String),
	/// The address is not one we send requests to.
	InvalidUrl(String),
}

impl std::fmt::Display for HttpError {
	fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
		match self {
			HttpError::Network(detail) => write!(f, "no connection: {detail}"),
			HttpError::Dropped(detail) => write!(f, "the connection was lost: {detail}"),
			HttpError::Tls(detail) => write!(f, "the secure connection failed: {detail}"),
			HttpError::Body(detail) => write!(f, "unexpected answer: {detail}"),
			HttpError::TooLarge(limit) => write!(f, "the answer is larger than {limit} bytes"),
			HttpError::Timeout(detail) => write!(f, "no answer in time: {detail}"),
			HttpError::InvalidUrl(detail) => write!(f, "invalid address: {detail}"),
		}
	}
}

impl std::error::Error for HttpError {}

/// Where a download's body goes ([`Transport::download`]): told the answer's status and headers before the first
/// byte of a successful body, so it can choose where the bytes go (a resumed part, or a fresh one for a whole file).
pub trait DownloadSink: std::io::Write {
	fn begin(&mut self, head: &Response) -> std::io::Result<()>;
}

/// Sends requests. Blocking: call it from a background thread.
pub trait Transport: Send + Sync {
	fn send(&self, request: Request) -> Result<Response, HttpError>;

	/// Like [`Transport::send`], but a successful body (2xx) is written to `sink` as it arrives instead of being
	/// kept, so a file of any size never sits in memory (Drive's downloads); the response comes back without it. The
	/// sink is shown the head first ([`DownloadSink::begin`]). An error body is kept as `send` keeps it. A sink that
	/// fails (a full disk, a cancelled download) ends the request with [`HttpError::Body`]. This default reads the
	/// whole body first, which is what a test server does.
	fn download(&self, request: Request, sink: &mut dyn DownloadSink) -> Result<Response, HttpError> {
		let mut response = self.send(request)?;
		if response.is_success() {
			let body = std::mem::take(&mut response.body);
			sink.begin(&response).map_err(writing)?;
			sink.write_all(&body).map_err(writing)?;
		}
		Ok(response)
	}

	/// Like [`Transport::send`], but the body is `length` bytes read from `body` as they are sent (Drive's uploads),
	/// so a part of any size never sits in memory; `request.body` is ignored and `Content-Length` is set here. A body
	/// that fails to read (a file that went away, an upload paused) ends the request with [`HttpError::Body`] (or
	/// [`HttpError::Dropped`] once bytes went out). This default reads the whole body first, which is what a test
	/// server does.
	fn upload(&self, request: Request, body: &mut dyn std::io::Read, length: u64) -> Result<Response, HttpError> {
		let mut bytes = Vec::new();
		std::io::Read::read_to_end(&mut std::io::Read::take(body, length), &mut bytes).map_err(reading)?;
		if bytes.len() as u64 != length {
			return Err(HttpError::Body(format!("the file ended after {} of {length} bytes", bytes.len())));
		}
		self.send(Request { body: Some(bytes), ..request })
	}
}

impl<T: Transport + ?Sized> Transport for Arc<T> {
	fn send(&self, request: Request) -> Result<Response, HttpError> {
		(**self).send(request)
	}

	fn download(&self, request: Request, sink: &mut dyn DownloadSink) -> Result<Response, HttpError> {
		(**self).download(request, sink)
	}

	fn upload(&self, request: Request, body: &mut dyn std::io::Read, length: u64) -> Result<Response, HttpError> {
		(**self).upload(request, body, length)
	}
}

fn writing(error: std::io::Error) -> HttpError {
	HttpError::Body(format!("writing the file: {error}"))
}

fn reading(error: std::io::Error) -> HttpError {
	HttpError::Body(format!("reading the file: {error}"))
}

/// The longest an upload's connection may take no bytes before the request ends.
const UPLOAD_STALL: Duration = Duration::from_secs(30);

/// The largest body the app reads: a JMAP response is at most what 200 messages with bodies make.
const MAX_BODY_BYTES: u64 = 64 * 1024 * 1024;

/// The real transport: ureq with the system's TLS and roots, 15 seconds to connect and 60 for the whole request.
/// It follows no redirect: Kite's own routes never answer with one, and a redirect would carry a token or a form
/// body (a code verifier, a refresh token) where the app did not send it. A caller that expects one (a presigned
/// download, later) gets the 3xx and follows it itself.
///
/// Downloads ([`Transport::download`]) go through an agent of their own: no limit on the whole request or the body,
/// which may take as long as a large file takes, but 60 seconds at most for the answer to start and for any one read,
/// so a connection that stalls still ends.
///
/// Uploads ([`Transport::upload`]) go through a third: no limit on sending the whole body, which takes as long as a
/// part takes on the link, but [`UPLOAD_STALL`] at most for any one write, so a connection that stops taking bytes
/// ends (a timeout, maybe sent, like the others) and a pause or a cancel does not wait for the socket to give up; then
/// two minutes for the answer (a part sent through Kite is stored before it is answered).
pub struct UreqTransport {
	agent: ureq::Agent,
	downloads: ureq::Agent,
	uploads: ureq::Agent,
}

impl UreqTransport {
	/// With the proxy the environment names, if any (ureq's own default).
	pub fn new() -> UreqTransport {
		UreqTransport::with_proxy(ureq::Proxy::try_from_env())
	}

	fn with_proxy(proxy: Option<ureq::Proxy>) -> UreqTransport {
		UreqTransport::build(proxy, UPLOAD_STALL)
	}

	fn build(proxy: Option<ureq::Proxy>, upload_stall: Duration) -> UreqTransport {
		let tls = || {
			ureq::tls::TlsConfig::builder()
				.provider(ureq::tls::TlsProvider::NativeTls)
				.root_certs(ureq::tls::RootCerts::PlatformVerifier)
				.build()
		};
		let config = ureq::Agent::config_builder()
			.http_status_as_error(false)
			.https_only(false)
			.timeout_connect(Some(Duration::from_secs(15)))
			.timeout_global(Some(Duration::from_secs(60)))
			.max_redirects(0)
			.user_agent(concat!("Kite-macOS/", env!("CARGO_PKG_VERSION")))
			.tls_config(tls())
			.proxy(proxy.clone())
			.build();
		let downloads = ureq::Agent::config_builder()
			.http_status_as_error(false)
			.https_only(false)
			.timeout_connect(Some(Duration::from_secs(15)))
			.timeout_recv_response(Some(Duration::from_secs(60)))
			.timeout_per_read(Some(Duration::from_secs(60)))
			.max_redirects(0)
			.user_agent(concat!("Kite-macOS/", env!("CARGO_PKG_VERSION")))
			.tls_config(tls())
			.proxy(proxy.clone())
			.build();
		let uploads = ureq::Agent::config_builder()
			.http_status_as_error(false)
			.https_only(false)
			.timeout_connect(Some(Duration::from_secs(15)))
			.timeout_recv_response(Some(Duration::from_secs(120)))
			.timeout_recv_body(Some(Duration::from_secs(60)))
			.timeout_per_write(Some(upload_stall))
			.max_redirects(0)
			.user_agent(concat!("Kite-macOS/", env!("CARGO_PKG_VERSION")))
			.tls_config(tls())
			.proxy(proxy)
			.build();
		let agent = |config| {
			let connector = BeforeSending(ureq::unversioned::transport::DefaultConnector::new());
			let resolver = BeforeSending(ureq::unversioned::resolver::DefaultResolver::default());
			ureq::Agent::with_parts(config, connector, resolver)
		};
		UreqTransport { agent: agent(config), downloads: agent(downloads), uploads: agent(uploads) }
	}
}

/// ureq's own resolver (looking up the host name) and connector (a proxy's CONNECT, the TCP connect, then the TLS
/// handshake), with every error they fail with marked [`NotSent`]: ureq does not say at which stage an I/O error
/// came, and only one from these two means the request never left the Mac. An I/O error without the mark came on a
/// connection already open, perhaps after the request went out.
#[derive(Debug)]
struct BeforeSending<T>(T);

impl<R: ureq::unversioned::resolver::Resolver> ureq::unversioned::resolver::Resolver for BeforeSending<R> {
	fn resolve(
		&self,
		uri: &ureq::http::Uri,
		config: &ureq::config::Config,
		timeout: ureq::unversioned::transport::NextTimeout,
	) -> Result<ureq::unversioned::resolver::ResolvedSocketAddrs, ureq::Error> {
		self.0.resolve(uri, config, timeout).map_err(not_sent)
	}

	fn empty(&self) -> ureq::unversioned::resolver::ResolvedSocketAddrs {
		self.0.empty()
	}
}

impl<C: ureq::unversioned::transport::Connector> ureq::unversioned::transport::Connector for BeforeSending<C> {
	type Out = C::Out;

	fn connect(
		&self,
		details: &ureq::unversioned::transport::ConnectionDetails,
		chained: Option<()>,
	) -> Result<Option<Self::Out>, ureq::Error> {
		self.0.connect(details, chained).map_err(not_sent)
	}
}

/// The mark [`BeforeSending`] puts on an error of the lookup or the connect: the request was not sent.
#[derive(Debug)]
struct NotSent(Box<dyn std::error::Error + Send + Sync>);

impl std::fmt::Display for NotSent {
	fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
		self.0.fmt(f)
	}
}

impl std::error::Error for NotSent {}

fn not_sent(error: ureq::Error) -> ureq::Error {
	match error {
		// The limit ran out during the lookup or the connect: which limit (a lookup that never ends runs into the total
		// one, `Global`) says nothing about the stage, and the stage is known here.
		ureq::Error::Timeout(timeout) => ureq::Error::Io(std::io::Error::new(
			std::io::ErrorKind::TimedOut,
			NotSent(Box::new(ureq::Error::Timeout(timeout))),
		)),
		// `classify` already gives each of these a class of its own.
		ureq::Error::Tls(_)
		| ureq::Error::NativeTls(_)
		| ureq::Error::BadUri(_)
		| ureq::Error::HostNotFound
		| ureq::Error::ConnectionFailed => error,
		ureq::Error::Io(io) => ureq::Error::Io(std::io::Error::new(io.kind(), NotSent(Box::new(io)))),
		// A proxy that refused the CONNECT or answered it with something that was not HTTP, and the like.
		other => ureq::Error::Io(std::io::Error::other(NotSent(Box::new(other)))),
	}
}

impl Default for UreqTransport {
	fn default() -> Self {
		UreqTransport::new()
	}
}

fn classify(error: ureq::Error) -> HttpError {
	match error {
		ureq::Error::Tls(detail) => HttpError::Tls(detail.to_string()),
		ureq::Error::NativeTls(detail) => HttpError::Tls(detail.to_string()),
		ureq::Error::BadUri(detail) => HttpError::InvalidUrl(detail),
		ureq::Error::BodyExceedsLimit(limit) => HttpError::TooLarge(limit),
		// Finding the host or connecting to it took too long: nothing was sent.
		ureq::Error::Timeout(timeout @ (ureq::Timeout::Resolve | ureq::Timeout::Connect)) => {
			HttpError::Network(format!("timed out: {timeout}"))
		}
		ureq::Error::Timeout(detail) => HttpError::Timeout(detail.to_string()),
		ureq::Error::HostNotFound | ureq::Error::ConnectionFailed => HttpError::Network(error.to_string()),
		// The lookup or the connect failed (marked by `BeforeSending`): nothing was sent.
		ureq::Error::Io(ref io) if io.get_ref().is_some_and(|inner| inner.is::<NotSent>()) => {
			HttpError::Network(error.to_string())
		}
		// Anything else came after the connection was made, whatever its kind (a reset, a closed socket, a local
		// address gone after a Wi-Fi switch, an answer that was not HTTP): the request may have reached the server.
		other => HttpError::Dropped(other.to_string()),
	}
}

fn http_request(request: Request) -> Result<ureq::http::Request<Vec<u8>>, HttpError> {
	let body = request.body.clone().unwrap_or_default();
	http_builder(&request).body(body).map_err(|e| HttpError::InvalidUrl(e.to_string()))
}

fn http_builder(request: &Request) -> ureq::http::request::Builder {
	let mut builder = ureq::http::Request::builder().uri(&request.url).method(request.method.as_str());
	for (name, value) in &request.headers {
		if !name.eq_ignore_ascii_case("content-length") {
			builder = builder.header(name, value);
		}
	}
	builder
}

fn head_of(response: &ureq::http::Response<ureq::Body>) -> Response {
	let headers = response
		.headers()
		.iter()
		.map(|(name, value)| (name.as_str().to_ascii_lowercase(), value.to_str().unwrap_or_default().to_string()))
		.collect();
	Response { status: response.status().as_u16(), headers, body: Vec::new() }
}

impl Transport for UreqTransport {
	fn send(&self, request: Request) -> Result<Response, HttpError> {
		let response = self.agent.run(http_request(request)?).map_err(classify)?;
		let mut answer = head_of(&response);
		answer.body = response.into_body().with_config().limit(MAX_BODY_BYTES).read_to_vec().map_err(classify)?;
		Ok(answer)
	}

	fn download(&self, request: Request, sink: &mut dyn DownloadSink) -> Result<Response, HttpError> {
		let response = self.downloads.run(http_request(request)?).map_err(classify)?;
		let mut answer = head_of(&response);
		if !answer.is_success() {
			answer.body = response.into_body().with_config().limit(64 * 1024).read_to_vec().map_err(classify)?;
			return Ok(answer);
		}
		sink.begin(&answer).map_err(writing)?;
		let mut reader = response.into_body().into_with_config().reader();
		let mut buffer = vec![0u8; 256 * 1024];
		loop {
			let read = match std::io::Read::read(&mut reader, &mut buffer) {
				Ok(0) => break,
				Ok(read) => read,
				Err(error) if error.kind() == std::io::ErrorKind::Interrupted => continue,
				Err(error) if error.kind() == std::io::ErrorKind::TimedOut => {
					return Err(HttpError::Timeout(error.to_string()));
				}
				Err(error) => return Err(HttpError::Network(error.to_string())),
			};
			sink.write_all(&buffer[..read]).map_err(writing)?;
		}
		Ok(answer)
	}

	fn upload(&self, request: Request, body: &mut dyn std::io::Read, length: u64) -> Result<Response, HttpError> {
		let mut limited = std::io::Read::take(body, length);
		// With its length named, ureq sends the body as it reads it, length-delimited, never chunked.
		let http = http_builder(&request)
			.header("Content-Length", length.to_string())
			.body(ureq::SendBody::from_reader(&mut limited))
			.map_err(|e| HttpError::InvalidUrl(e.to_string()))?;
		let response = self.uploads.run(http).map_err(classify)?;
		let mut answer = head_of(&response);
		answer.body = response.into_body().with_config().limit(1024 * 1024).read_to_vec().map_err(classify)?;
		Ok(answer)
	}
}

#[cfg(test)]
mod classify_tests {
	use std::io::{Error as IoError, ErrorKind};

	use super::*;

	/// Errors that never left the Mac are told apart from ones after the connection was made, which a request that
	/// is not safe to repeat must treat as perhaps received. What tells them apart is the stage, not the kind: an
	/// I/O error is "not sent" only when the connector marked it.
	#[test]
	fn errors_say_whether_the_request_may_have_left() {
		let kinds = [
			ErrorKind::ConnectionRefused,
			ErrorKind::NetworkUnreachable,
			ErrorKind::HostUnreachable,
			ErrorKind::AddrNotAvailable,
			ErrorKind::ConnectionReset,
			ErrorKind::BrokenPipe,
			ErrorKind::UnexpectedEof,
		];
		for kind in kinds {
			let during_connect = classify(not_sent(ureq::Error::Io(IoError::new(kind, "x"))));
			assert!(matches!(during_connect, HttpError::Network(_)), "{kind:?} while connecting");
			let once_open = classify(ureq::Error::Io(IoError::new(kind, "x")));
			assert!(matches!(once_open, HttpError::Dropped(_)), "{kind:?} on an open connection");
		}
		// Not I/O errors, but from the connect too (a proxy that refused the CONNECT): not sent either.
		let proxy = || ureq::Error::ConnectProxyFailed("403 Forbidden".into());
		assert!(matches!(classify(not_sent(proxy())), HttpError::Network(_)));
		assert!(matches!(classify(proxy()), HttpError::Dropped(_)));
		assert!(matches!(classify(not_sent(ureq::Error::Tls("bad certificate"))), HttpError::Tls(_)));
		assert!(matches!(classify(not_sent(ureq::Error::Timeout(ureq::Timeout::Connect))), HttpError::Network(_)));
		assert!(matches!(classify(ureq::Error::HostNotFound), HttpError::Network(_)));
		assert!(matches!(classify(ureq::Error::ConnectionFailed), HttpError::Network(_)));
		assert!(matches!(classify(ureq::Error::Timeout(ureq::Timeout::Connect)), HttpError::Network(_)));
		assert!(matches!(classify(ureq::Error::Timeout(ureq::Timeout::Resolve)), HttpError::Network(_)));
		assert!(matches!(classify(ureq::Error::Timeout(ureq::Timeout::RecvResponse)), HttpError::Timeout(_)));
		// A lookup that never ends runs into the total limit: a timeout like any other, but from before sending.
		for timeout in [ureq::Timeout::Global, ureq::Timeout::PerCall, ureq::Timeout::Resolve] {
			assert!(matches!(classify(not_sent(ureq::Error::Timeout(timeout))), HttpError::Network(_)), "{timeout:?}");
		}
		assert!(matches!(classify(ureq::Error::Timeout(ureq::Timeout::Global)), HttpError::Timeout(_)));
		assert!(matches!(classify(ureq::Error::Tls("bad certificate")), HttpError::Tls(_)));
	}

	/// The real transport, against a host name that can never be found (`.invalid`, RFC 2606): the lookup comes
	/// before the connect, and is how the first request fails once the Mac is offline. Nothing was sent.
	#[test]
	fn the_transport_marks_a_failed_lookup() {
		// Never through a proxy from the environment, which would look the name up itself.
		let transport = UreqTransport::with_proxy(None);
		let unknown = transport.send(Request::post_form("http://kite-host-check.invalid/x", &[("a", "1")]));
		assert!(matches!(unknown, Err(HttpError::Network(_))), "{unknown:?}");
	}

	/// The real transport, against sockets on this machine: a port nothing listens on is never sent to; a server
	/// that reads the request and closes without answering may have taken it.
	#[test]
	fn the_transport_marks_the_connect_stage() {
		let closed = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
		let port = closed.local_addr().unwrap().port();
		drop(closed);
		let transport = UreqTransport::with_proxy(None);
		let refused = transport.send(Request::post_form(format!("http://127.0.0.1:{port}/x"), &[("a", "1")]));
		assert!(matches!(refused, Err(HttpError::Network(_))), "{refused:?}");

		let server = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
		let port = server.local_addr().unwrap().port();
		let hangs_up = std::thread::spawn(move || {
			use std::io::Read;
			let (mut stream, _) = server.accept().unwrap();
			let mut request = [0_u8; 1024];
			let _ = stream.read(&mut request);
			// Closed without an answer.
		});
		let lost = transport.send(Request::post_form(format!("http://127.0.0.1:{port}/x"), &[("a", "1")]));
		// Should the request not have reached the server, wake it, so the join cannot wait forever.
		let _ = std::net::TcpStream::connect(("127.0.0.1", port));
		hangs_up.join().unwrap();
		assert!(matches!(lost, Err(HttpError::Dropped(_))), "{lost:?}");
	}

	/// An upload goes out as it is read, length-delimited (never chunked), and its answer comes back as `send`'s.
	#[test]
	fn the_transport_streams_an_upload() {
		use std::io::{BufRead, BufReader, Read, Write};
		let server = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
		let port = server.local_addr().unwrap().port();
		let serving = std::thread::spawn(move || {
			let (stream, _) = server.accept().unwrap();
			let mut reader = BufReader::new(stream.try_clone().unwrap());
			let mut head = Vec::new();
			loop {
				let mut line = String::new();
				reader.read_line(&mut line).unwrap();
				if line == "\r\n" || line.is_empty() {
					break;
				}
				head.push(line.trim_end().to_ascii_lowercase());
			}
			let length: usize = head
				.iter()
				.find_map(|line| line.strip_prefix("content-length: ").map(|value| value.parse().unwrap()))
				.unwrap();
			let mut body = vec![0; length];
			reader.read_exact(&mut body).unwrap();
			let mut stream = stream;
			let answer = b"{\"etag\":\"e1\"}";
			write!(stream, "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n", answer.len()).unwrap();
			stream.write_all(answer).unwrap();
			(head, body)
		});
		let transport = UreqTransport::with_proxy(None);
		let mut file = std::io::Cursor::new(vec![7_u8; 300_000]);
		let request =
			Request { method: Method::Put, url: format!("http://127.0.0.1:{port}/p"), headers: vec![], body: None };
		let answer = transport.upload(request, &mut file, 200_000).unwrap();
		let (head, body) = serving.join().unwrap();
		assert_eq!(answer.json().unwrap()["etag"], "e1");
		assert_eq!(body.len(), 200_000, "only the length asked for");
		assert!(!head.iter().any(|line| line.contains("chunked")), "{head:?}");
		assert_eq!(file.position(), 200_000);
	}

	/// A connection that stops taking an upload's bytes (the server, or the link, went quiet) ends after the stall
	/// limit, as a request that may have been sent, instead of holding the upload's thread until the socket gives up.
	#[test]
	fn a_stalled_upload_ends() {
		use std::io::{BufRead, BufReader};
		let server = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
		let port = server.local_addr().unwrap().port();
		let (ended_tx, ended_rx) = std::sync::mpsc::channel::<()>();
		let serving = std::thread::spawn(move || {
			let (stream, _) = server.accept().unwrap();
			// The head is read, then nothing more: the socket's buffers fill and the client's writes stop.
			let mut reader = BufReader::new(stream);
			loop {
				let mut line = String::new();
				reader.read_line(&mut line).unwrap();
				if line == "\r\n" || line.is_empty() {
					break;
				}
			}
			let _ = ended_rx.recv_timeout(Duration::from_secs(30));
		});
		let transport = UreqTransport::build(None, Duration::from_millis(300));
		let length = 256 * 1024 * 1024;
		let mut body = std::io::Read::take(std::io::repeat(7), length);
		let request =
			Request { method: Method::Put, url: format!("http://127.0.0.1:{port}/p"), headers: vec![], body: None };
		let started = std::time::Instant::now();
		let stalled = transport.upload(request, &mut body, length);
		let _ = ended_tx.send(());
		serving.join().unwrap();
		assert!(matches!(stalled, Err(HttpError::Timeout(_))), "{stalled:?}");
		assert!(started.elapsed() < Duration::from_secs(20), "it ended by the stall limit: {:?}", started.elapsed());
	}
}

#[cfg(test)]
pub mod fake {
	//! A scripted server for tests: answers by method and URL (prefix match on the path, the query ignored), records
	//! every request.

	use std::sync::Mutex;

	use super::{HttpError, Method, Request, Response, Transport};

	type Handler = Box<dyn Fn(&Request) -> Result<Response, HttpError> + Send + Sync>;

	#[derive(Default)]
	pub struct FakeTransport {
		routes: Mutex<Vec<(Method, String, Handler)>>,
		pub requests: Mutex<Vec<Request>>,
	}

	pub fn json(status: u16, body: serde_json::Value) -> Response {
		Response {
			status,
			headers: vec![("content-type".into(), "application/json".into())],
			body: body.to_string().into_bytes(),
		}
	}

	impl FakeTransport {
		pub fn on(
			&self,
			method: Method,
			url: &str,
			handler: impl Fn(&Request) -> Result<Response, HttpError> + Send + Sync + 'static,
		) {
			self.routes.lock().unwrap().push((method, url.to_string(), Box::new(handler)));
		}

		pub fn requests_to(&self, url: &str) -> Vec<Request> {
			self.requests.lock().unwrap().iter().filter(|request| request.url.starts_with(url)).cloned().collect()
		}
	}

	impl Transport for FakeTransport {
		fn send(&self, request: Request) -> Result<Response, HttpError> {
			self.requests.lock().unwrap().push(request.clone());
			let path = request.url.split('?').next().unwrap_or_default().to_string();
			let routes = self.routes.lock().unwrap();
			// The latest route that matches wins, so a test can replace an answer. A route ending in `*` matches
			// every path that starts with what comes before it.
			for (method, url, handler) in routes.iter().rev() {
				let matches = match url.strip_suffix('*') {
					Some(prefix) => path.starts_with(prefix),
					None => path == *url,
				};
				if *method == request.method && matches {
					return handler(&request);
				}
			}
			Ok(Response { status: 404, headers: Vec::new(), body: b"not found".to_vec() })
		}
	}
}

#[cfg(test)]
mod tests {
	use super::*;

	#[test]
	fn forms_and_headers() {
		let request = Request::post_form("https://kite.example/t", &[("a", "1 2"), ("b", "x&y")]).bearer("tok");
		assert_eq!(request.body.as_deref(), Some(&b"a=1+2&b=x%26y"[..]));
		assert!(request.headers.contains(&("Authorization".into(), "Bearer tok".into())));
		let response =
			Response { status: 401, headers: vec![("www-authenticate".into(), "Bearer".into())], body: vec![] };
		assert_eq!(response.header("WWW-Authenticate"), Some("Bearer"));
		assert!(!response.is_success());
	}
}
