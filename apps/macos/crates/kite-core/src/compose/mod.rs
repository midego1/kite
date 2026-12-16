//! Writing mail (PLAN.md 2.4 "Versturen", 3.1 and 5.4 phase 4): the drafts the composer writes, how they are kept on
//! this Mac and how they reach Kite.
//!
//! - **One draft, two copies.** The composer writes a [`Draft`] into its own database on this Mac ([`store`],
//!   `drafts.sqlite` beside the outbox) a moment after each change, so a crash or a quit never loses what was typed: an
//!   open composer is opened again at the next start. The sync task ([`sync`]) then saves it to Kite's Drafts a few
//!   seconds after the last change ([`SAVE_AFTER_MS`]).
//! - **Saving on Kite.** JMAP mail cannot be changed, so each save replaces the draft: one request asks for the drafts
//!   with this draft's own Message-ID and creates the new version ([`sync::replace_request`]); only once that version
//!   exists does a second destroy the ones before ([`sync::tidy_request`]), so a refused save loses nothing. A save
//!   whose answer was lost leaves its copy behind only until the next save, which replaces it too, so Kite never
//!   keeps two copies of one draft. (A local draft can also take over a message of Kite's Drafts, which its first
//!   save replaces: [`store::DraftStore::insert`] with `replaces`. Nothing in the app opens one that way yet.)
//! - **Replies and forwards** start from the web's rules ([`reply`]): the subject, who it goes to, the threading
//!   headers and the quote. The headers of the message answered (its Message-ID, References and Cc) are read from Kite
//!   before the first save, since the cache does not keep them.
//!
//! - **Sending** ([`sync`]): Send closes the composer and holds the message for the web's undo-send delay
//!   ([`undo_send_seconds`]); Undo within it opens it again. Then the draft is saved and handed to `EmailSubmission/set`,
//!   and a send goes out at most once: the draft is marked [`Sending::Out`] before the request leaves, a request that
//!   never reached Kite is tried again, and one whose answer was lost is never repeated but checked (a send removes
//!   the draft from Kite's Drafts) and, when that cannot be told, given back to the person to decide.
//! - **From** is one of the addresses Kite lets this user send as from the draft's mailbox ([`Identity`], read with
//!   `Identity/get`), and **bounced addresses** ([`Bounced`], the web's Settings → Bounced addresses) are marked in the
//!   composer and confirmed once before sending, as on the web.
//!
//! Attachments come with phase 4c.

pub mod attachments;
pub mod editor;
pub mod reply;
pub mod send;
pub mod store;
pub mod sync;

use serde::{Deserialize, Serialize};

/// The sync task's name, its commands' domain and its notices' source.
pub const NAME: &str = "compose";
/// How long after the last change a draft is saved on Kite.
pub const SAVE_AFTER_MS: i64 = 3_000;

/// The undo-send delay when Kite does not say it (a Kite from before its app capability described the composer): the
/// app's own choice, a moment to take a send back. The web's setting starts at no delay, but this is used only when
/// the person's setting cannot be read.
pub const DEFAULT_UNDO_SEND_SECONDS: i64 = 5;

/// Where a draft's send stands.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum Sending {
	/// Not being sent: a draft being written.
	#[default]
	No,
	/// Send was pressed; it leaves at `send_at`, and Undo can still take it back.
	Waiting,
	/// The send request is out (or was, when the app stopped): never asked for again.
	Out,
	/// The send request's answer was lost: whether it went out is checked, never by sending again.
	Unknown,
}

impl Sending {
	pub fn raw(self) -> i64 {
		match self {
			Sending::No => 0,
			Sending::Waiting => 1,
			Sending::Out => 2,
			Sending::Unknown => 3,
		}
	}

	pub fn from_raw(raw: i64) -> Sending {
		match raw {
			1 => Sending::Waiting,
			2 => Sending::Out,
			3 => Sending::Unknown,
			_ => Sending::No,
		}
	}
}

/// An address this user may send as (JMAP `Identity`): one of a mailbox's own addresses or a connected account's.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Identity {
	/// Kite's id, `<mailboxId>~<address>`.
	pub id: String,
	pub mailbox_id: String,
	pub name: String,
	pub email: String,
}

impl Identity {
	/// As the From field shows it and a draft keeps it.
	pub fn display(&self) -> String {
		Address { name: self.name.clone(), email: self.email.clone() }.display()
	}
}

/// An address on the user's bounced list (a hard bounce or a complaint), as Settings → Bounced addresses lists it.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Bounced {
	pub address: String,
	/// `bounce` or `complaint`.
	pub reason: String,
	/// The receiving server's words, if any.
	pub detail: Option<String>,
}

impl Bounced {
	/// The composer's note under the fields, in the web's words.
	pub fn note(&self) -> String {
		match self.reason.as_str() {
			"complaint" => format!("{} marked earlier mail as spam.", self.address),
			_ => format!("Mail to {} bounced before.", self.address),
		}
	}
}

/// The listed recipients of a draft that the person has not confirmed yet (lowercase addresses).
pub fn unconfirmed_bounced(draft: &Draft, bounced: &[Bounced]) -> Vec<String> {
	let listed: std::collections::HashSet<String> = bounced.iter().map(|entry| entry.address.to_lowercase()).collect();
	let mut found = Vec::new();
	for list in [&draft.to, &draft.cc, &draft.bcc] {
		for address in parse_list(list).0 {
			let address = address.email.to_lowercase();
			if listed.contains(&address)
				&& !draft.confirmed.iter().any(|confirmed| confirmed.eq_ignore_ascii_case(&address))
				&& !found.contains(&address)
			{
				found.push(address);
			}
		}
	}
	found
}

/// What stops a draft from being sent, in the web composer's words, or None. `identities` are the addresses this user
/// may send as (all mailboxes; an empty list is one not read yet, which Kite then checks).
pub fn send_problem(draft: &Draft, identities: &[Identity]) -> Option<String> {
	let mut bad = Vec::new();
	let mut recipients = 0;
	for list in [&draft.to, &draft.cc, &draft.bcc] {
		let (good, wrong) = parse_list(list);
		recipients += good.len();
		bad.extend(wrong);
	}
	if !bad.is_empty() {
		return Some(format!("Check {}: it is not an email address.", bad.join(", ")));
	}
	if recipients == 0 {
		return Some("Add at least one recipient.".into());
	}
	let from = address_of(&draft.from);
	let own = identities.iter().filter(|identity| identity.mailbox_id == draft.mailbox_id);
	if !identities.is_empty() && !own.clone().any(|identity| identity.email.eq_ignore_ascii_case(&from)) {
		return Some("Choose a From address you may send as.".into());
	}
	None
}

/// The From to use instead of `from` once Kite's identities are known: None while `from` is one of the mailbox's
/// identities (or none is known), else the mailbox's first identity. A reply starts from the address the message it
/// answers was sent from, which this user may no longer send as.
pub fn allowed_from(from: &str, mailbox_id: &str, identities: &[Identity]) -> Option<String> {
	let address = address_of(from);
	let mut own = identities.iter().filter(|identity| identity.mailbox_id == mailbox_id).peekable();
	let first = own.peek().map(|identity| identity.display())?;
	(!own.any(|identity| identity.email.eq_ignore_ascii_case(&address))).then_some(first)
}

/// What a draft started as.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Kind {
	#[default]
	New,
	Reply,
	ReplyAll,
	Forward,
}

impl Kind {
	pub fn raw(self) -> &'static str {
		match self {
			Kind::New => "new",
			Kind::Reply => "reply",
			Kind::ReplyAll => "reply_all",
			Kind::Forward => "forward",
		}
	}

	pub fn from_raw(raw: &str) -> Kind {
		match raw {
			"reply" => Kind::Reply,
			"reply_all" => Kind::ReplyAll,
			"forward" => Kind::Forward,
			_ => Kind::New,
		}
	}
}

/// A message being written.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Draft {
	/// Made here once ([`new_draft_id`]), never sent.
	pub id: String,
	/// The Kite mailbox it is written in (its Drafts is `<mailbox>~drafts`).
	pub mailbox_id: String,
	/// The address it is sent from.
	pub from: String,
	/// The recipients as typed: comma-separated, each `Name <address>` or a bare address.
	pub to: String,
	pub cc: String,
	pub bcc: String,
	pub subject: String,
	/// The editor's HTML: what was written, then the folded quote of a reply or forward.
	pub html: String,
	/// The plain text the editor derives from it, sent as the text part.
	pub text: String,
	pub kind: Kind,
	/// The message answered or forwarded (Kite's id), if any.
	pub parent_id: Option<String>,
	/// The threading headers, ids without angle brackets, once known ([`Draft::resolved`]).
	pub in_reply_to: Option<String>,
	pub references: Vec<String>,
	/// The parent's headers were read (or nothing needs reading): the draft may be saved on Kite.
	pub resolved: bool,
	/// The draft's own Message-ID, without angle brackets, the same for every saved version.
	pub message_id: String,
	/// The id of the copy on Kite last saved (or the draft opened from Drafts), destroyed by the next save.
	pub server_id: Option<String>,
	/// Raised by every change here; `saved_revision` is the one Kite holds.
	pub revision: i64,
	pub saved_revision: i64,
	/// A composer shows it: opened again at the next start.
	pub open: bool,
	/// Milliseconds.
	pub created_at: i64,
	pub updated_at: i64,
	/// Why the last save on Kite failed, in plain words, while it does.
	pub error: Option<String>,
	/// Where its send stands.
	pub sending: Sending,
	/// When a waiting send leaves (milliseconds): Undo works until then.
	pub send_at: Option<i64>,
	/// Bounced recipients the person confirmed sending to anyway (`confirmedSuppressed`).
	pub confirmed: Vec<String>,
	/// `error` is why a send did not go out (or may not have), not a refused save.
	pub not_sent: bool,
	/// A forward's files that were not carried over, by why ([`store::LeftOut::json`]), for the composer to say.
	pub left_out: Option<String>,
}

impl Draft {
	/// A new, empty draft in a mailbox, from one of its addresses.
	pub fn new(mailbox_id: &str, from: &str, now_ms: i64) -> Draft {
		Draft {
			id: new_draft_id(),
			mailbox_id: mailbox_id.to_string(),
			from: from.to_string(),
			message_id: new_message_id(from),
			resolved: true,
			open: true,
			created_at: now_ms,
			updated_at: now_ms,
			..Draft::default()
		}
	}

	/// Whether anything was written: a composer closed with nothing in it leaves no draft.
	pub fn is_empty(&self) -> bool {
		self.to.trim().is_empty()
			&& self.cc.trim().is_empty()
			&& self.bcc.trim().is_empty()
			&& self.subject.trim().is_empty()
			&& self.text.trim().is_empty()
	}

	/// Kite does not hold this version yet.
	pub fn unsaved(&self) -> bool {
		self.revision > self.saved_revision
	}

	/// The id of the identity it is sent as: the From address in the draft's mailbox (Kite's `<mailboxId>~<address>`).
	pub fn identity_id(&self) -> String {
		format!("{}~{}", self.mailbox_id, address_of(&self.from).to_lowercase())
	}

	/// The JMAP id of the mailbox's Drafts.
	pub fn drafts_mailbox(&self) -> String {
		format!("{}~drafts", self.mailbox_id)
	}
}

/// The editable part of a draft the composer sends: every field but the bookkeeping.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct Fields {
	pub from: String,
	pub to: String,
	pub cc: String,
	pub bcc: String,
	pub subject: String,
	pub html: String,
	pub text: String,
}

impl Fields {
	/// These fields (a draft's row as it is now) with what `new` changed from `since`: a field `new` left as it was
	/// keeps the row's value, which may have been filled in meanwhile. The body's HTML and text go together.
	pub fn with_changes(&self, since: &Fields, new: &Fields) -> Fields {
		let pick = |now: &String, was: &String, new: &String| if new == was { now.clone() } else { new.clone() };
		let body_changed = new.html != since.html || new.text != since.text;
		let (html, text) =
			if body_changed { (new.html.clone(), new.text.clone()) } else { (self.html.clone(), self.text.clone()) };
		Fields {
			from: pick(&self.from, &since.from, &new.from),
			to: pick(&self.to, &since.to, &new.to),
			cc: pick(&self.cc, &since.cc, &new.cc),
			bcc: pick(&self.bcc, &since.bcc, &new.bcc),
			subject: pick(&self.subject, &since.subject, &new.subject),
			html,
			text,
		}
	}
}

impl Draft {
	pub fn fields(&self) -> Fields {
		Fields {
			from: self.from.clone(),
			to: self.to.clone(),
			cc: self.cc.clone(),
			bcc: self.bcc.clone(),
			subject: self.subject.clone(),
			html: self.html.clone(),
			text: self.text.clone(),
		}
	}

	/// Takes the composer's fields; true when anything changed (the revision is then raised by the store).
	pub fn apply(&mut self, fields: &Fields) -> bool {
		if self.fields() == *fields {
			return false;
		}
		self.from = fields.from.clone();
		self.to = fields.to.clone();
		self.cc = fields.cc.clone();
		self.bcc = fields.bcc.clone();
		self.subject = fields.subject.clone();
		self.html = fields.html.clone();
		self.text = fields.text.clone();
		true
	}
}

fn random_hex(bytes: usize) -> String {
	let mut buffer = vec![0u8; bytes];
	getrandom::fill(&mut buffer).expect("the system's random source");
	buffer.iter().map(|byte| format!("{byte:02x}")).collect()
}

/// A fresh local draft id.
pub fn new_draft_id() -> String {
	format!("dft_{}", random_hex(16))
}

/// A fresh Message-ID for a draft from `from`, without angle brackets: `kite.<random>@<from's domain>`, as the web's
/// sends name theirs.
pub fn new_message_id(from: &str) -> String {
	let domain = address_of(from).rsplit_once('@').map(|(_, domain)| domain.to_string());
	let domain = domain.filter(|domain| !domain.is_empty()).unwrap_or_else(|| "kite.invalid".into());
	format!("kite.{}@{}", random_hex(16), domain)
}

/// One recipient: a display name (maybe empty) and the address.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Address {
	pub name: String,
	pub email: String,
}

impl Address {
	/// As a header shows it: `Name <address>`, or the bare address.
	pub fn display(&self) -> String {
		if self.name.is_empty() { self.email.clone() } else { format!("{} <{}>", quote_name(&self.name), self.email) }
	}
}

fn quote_name(name: &str) -> String {
	if name.chars().any(|character| ",;<>@\"".contains(character)) {
		format!("\"{}\"", name.replace('\\', "\\\\").replace('"', "\\\""))
	} else {
		name.to_string()
	}
}

/// The entries of an address list (`splitEmailAddressList` on the web): split on `,` and `;` outside quotes and angle
/// brackets.
pub fn split_addresses(value: &str) -> Vec<String> {
	let mut entries = Vec::new();
	let mut current = String::new();
	let (mut quoted, mut angled, mut escaped) = (false, false, false);
	for character in value.chars() {
		if escaped {
			current.push(character);
			escaped = false;
			continue;
		}
		match character {
			'\\' if quoted => {
				current.push(character);
				escaped = true;
				continue;
			}
			'"' if !angled => quoted = !quoted,
			'<' if !quoted => angled = true,
			'>' if !quoted => angled = false,
			',' | ';' if !quoted && !angled => {
				if !current.trim().is_empty() {
					entries.push(current.trim().to_string());
				}
				current.clear();
				continue;
			}
			_ => {}
		}
		current.push(character);
	}
	if !current.trim().is_empty() {
		entries.push(current.trim().to_string());
	}
	entries
}

/// The entries of a list the mail cache wrote (`Name <address>` joined with `, `, names unquoted): a piece with no
/// address is the start of the next one's name (`Doe, Ann <ann@b>`), which is then quoted.
pub fn split_cached_addresses(value: &str) -> Vec<String> {
	let mut entries = Vec::new();
	let mut name_start: Vec<String> = Vec::new();
	for entry in split_addresses(value) {
		if !entry.contains('@') {
			name_start.push(entry);
			continue;
		}
		if name_start.is_empty() {
			entries.push(entry);
			continue;
		}
		let start = std::mem::take(&mut name_start).join(", ");
		match parse_address(&entry).filter(|_| entry.contains('<')) {
			Some(address) => {
				let name = if address.name.is_empty() { start } else { format!("{start}, {}", address.name) };
				entries.push(Address { name, ..address }.display());
			}
			None => entries.push(entry),
		}
	}
	entries
}

/// The address of one entry (`Name <a@b>` → `a@b`), trimmed.
pub fn address_of(entry: &str) -> String {
	let entry = entry.trim();
	match (entry.rfind('<'), entry.rfind('>')) {
		(Some(open), Some(close)) if open < close => entry[open + 1..close].trim().to_string(),
		_ => entry.trim_matches('"').trim().to_string(),
	}
}

/// The address, lower case, for comparing.
pub fn normalize(entry: &str) -> String {
	address_of(entry).to_lowercase()
}

/// One entry as JMAP takes it: a bare address, or a name and an address in angle brackets that end the entry. Text
/// after the closing bracket, or a bracket in the name outside its quotes (two addresses in one entry), makes the
/// whole entry not an address, so nothing typed is dropped on the way to Kite.
pub fn parse_address(entry: &str) -> Option<Address> {
	if entry.contains('<') && !entry.trim_end().ends_with('>') {
		return None;
	}
	let email = address_of(entry);
	if !is_address(&email) {
		return None;
	}
	let name = match entry.trim().rfind('<') {
		Some(open) => {
			let name = entry.trim()[..open].trim();
			if name_is_malformed(name) {
				return None;
			}
			unquote_name(name)
		}
		None => String::new(),
	};
	Some(Address { name, email })
}

/// Whether a display name holds `<` or `>` outside a quoted part (where a backslash escapes the next character), or
/// opens a quote it never closes (`"Sam <s@a.test>, Jo <j@b.test>` would otherwise read as Jo alone).
fn name_is_malformed(name: &str) -> bool {
	let mut quoted = false;
	let mut characters = name.chars();
	while let Some(character) = characters.next() {
		match character {
			'\\' if quoted => {
				characters.next();
			}
			'"' => quoted = !quoted,
			'<' | '>' if !quoted => return true,
			_ => {}
		}
	}
	quoted
}

/// A display name as written: one enclosing pair of quotes taken off and its escapes read, so a name ending in a
/// quote keeps it.
fn unquote_name(name: &str) -> String {
	let Some(inner) = name.strip_prefix('"').and_then(|rest| rest.strip_suffix('"')).filter(|_| name.len() >= 2) else {
		return name.to_string();
	};
	let mut unquoted = String::with_capacity(inner.len());
	let mut characters = inner.chars();
	while let Some(character) = characters.next() {
		if character == '\\' {
			unquoted.extend(characters.next());
		} else {
			unquoted.push(character);
		}
	}
	unquoted
}

/// Whether `value` looks like an address: one `@` with text on both sides and no spaces or brackets.
pub fn is_address(value: &str) -> bool {
	let Some((local, domain)) = value.split_once('@') else { return false };
	!local.is_empty()
		&& !domain.is_empty()
		&& !domain.contains('@')
		&& !value.chars().any(|character| character.is_whitespace() || "<>,;\"".contains(character))
}

/// The recipients of a typed list: each entry that is an address, and the entries that are not.
pub fn parse_list(value: &str) -> (Vec<Address>, Vec<String>) {
	let mut good = Vec::new();
	let mut bad = Vec::new();
	for entry in split_addresses(value) {
		match parse_address(&entry) {
			Some(address) => good.push(address),
			None => bad.push(entry),
		}
	}
	(good, bad)
}

#[cfg(test)]
mod tests {
	use super::*;

	#[test]
	fn address_lists_split_outside_quotes_and_brackets() {
		assert_eq!(
			split_addresses(r#"Sam <sam@a.test>, "Doe, Jo" <jo@b.test>; plain@c.test,, "a\"b, c" <q@d.test>"#),
			[r#"Sam <sam@a.test>"#, r#""Doe, Jo" <jo@b.test>"#, "plain@c.test", r#""a\"b, c" <q@d.test>"#]
		);
		assert!(split_addresses("  ").is_empty());
		assert_eq!(address_of("Sam <Sam@A.test>"), "Sam@A.test");
		assert_eq!(normalize(" Sam <Sam@A.test> "), "sam@a.test");
		assert_eq!(address_of("plain@c.test"), "plain@c.test");
	}

	#[test]
	fn entries_parse_into_names_and_addresses_and_the_rest_is_kept_apart() {
		let (good, bad) = parse_list(r#""Doe, Jo" <jo@b.test>, sam@a.test, not an address, x@, <y@z.test>"#);
		assert_eq!(
			good,
			[
				Address { name: "Doe, Jo".into(), email: "jo@b.test".into() },
				Address { name: String::new(), email: "sam@a.test".into() },
				Address { name: String::new(), email: "y@z.test".into() },
			]
		);
		assert_eq!(bad, ["not an address", "x@"]);
		let (good, bad) = parse_list("Sam <sam@a.test> not an address, Jo <jo@b.test> , <y@z.test>>");
		assert_eq!(good, [Address { name: "Jo".into(), email: "jo@b.test".into() }]);
		assert_eq!(bad, ["Sam <sam@a.test> not an address", "<y@z.test>>"]);
		assert_eq!(Address { name: "Doe, Jo".into(), email: "jo@b.test".into() }.display(), r#""Doe, Jo" <jo@b.test>"#);
		assert_eq!(Address { name: "Sam".into(), email: "s@a.test".into() }.display(), "Sam <s@a.test>");
	}

	#[test]
	fn a_cached_list_keeps_names_with_commas_together() {
		assert_eq!(
			split_cached_addresses("Doe, Ann <ann@b.test>, sam@a.test, Lee <lee@c.test>"),
			[r#""Doe, Ann" <ann@b.test>"#, "sam@a.test", "Lee <lee@c.test>"]
		);
		assert_eq!(split_cached_addresses("A, B, C <c@d.test>"), [r#""A, B, C" <c@d.test>"#]);
		assert_eq!(split_cached_addresses("nobody"), Vec::<String>::new());
	}

	/// Two addresses typed as one entry are not one address: the send check names the entry instead of sending to the
	/// second only. A bracket inside a quoted name is part of the name.
	#[test]
	fn an_entry_with_two_addresses_is_not_an_address() {
		assert_eq!(parse_address("Sam <sam@a.test> and Jo <jo@b.test>"), None);
		assert_eq!(parse_address("Sam > Jo <jo@b.test>"), None);
		assert_eq!(parse_address(r#""Sam <sam@a.test>, Jo <jo@b.test>"#), None, "a quote never closed");
		assert_eq!(
			parse_address(r#""Sam <boss>" <sam@a.test>"#),
			Some(Address { name: "Sam <boss>".into(), email: "sam@a.test".into() })
		);
		assert_eq!(parse_address("sam@a.test").map(|address| address.email).as_deref(), Some("sam@a.test"));
		let draft = Draft { to: "Sam <sam@a.test> and Jo <jo@b.test>".into(), ..Draft::new("m1", "o@x.test", 1) };
		assert_eq!(
			send_problem(&draft, &[]).as_deref(),
			Some("Check Sam <sam@a.test> and Jo <jo@b.test>: it is not an email address.")
		);
	}

	#[test]
	fn a_shown_address_reads_back_as_it_was() {
		for name in ["Doe, Jo", "Jo \"JJ\"", "Ends in a quote\"", "Back\\slash", "\"", "Plain"] {
			let address = Address { name: name.into(), email: "jo@b.test".into() };
			assert_eq!(parse_address(&address.display()), Some(address), "{name}");
		}
	}

	#[test]
	fn a_draft_is_new_until_something_is_written_and_names_its_own_message_id() {
		let mut draft = Draft::new("m1", "Owner <owner@example.com>", 5);
		assert!(draft.id.starts_with("dft_") && draft.id.len() == 36);
		assert!(draft.message_id.starts_with("kite.") && draft.message_id.ends_with("@example.com"));
		assert_ne!(draft.message_id, Draft::new("m1", "owner@example.com", 5).message_id);
		assert_eq!(draft.drafts_mailbox(), "m1~drafts");
		assert!(draft.is_empty() && draft.resolved && draft.open && !draft.unsaved());
		let mut fields = draft.fields();
		assert!(!draft.apply(&fields), "nothing changed");
		fields.text = "Hi".into();
		assert!(draft.apply(&fields));
		assert!(!draft.is_empty());
		assert_eq!(new_message_id("nobody").rsplit_once('@').unwrap().1, "kite.invalid");
	}

	#[test]
	fn a_draft_needs_recipients_good_addresses_and_a_from_it_may_send_as() {
		let identities = [
			Identity {
				id: "m1~owner@example.com".into(),
				mailbox_id: "m1".into(),
				name: "Owner".into(),
				email: "owner@example.com".into(),
			},
			Identity {
				id: "m2~sales@example.com".into(),
				mailbox_id: "m2".into(),
				name: String::new(),
				email: "sales@example.com".into(),
			},
		];
		let mut draft = Draft::new("m1", "Owner <OWNER@example.com>", 5);
		assert_eq!(send_problem(&draft, &identities).as_deref(), Some("Add at least one recipient."));
		draft.bcc = "sam@a.test".into();
		assert_eq!(send_problem(&draft, &identities), None, "Bcc alone is enough; the From matches without case");
		draft.to = "sam@a.test, nobody".into();
		assert_eq!(send_problem(&draft, &identities).as_deref(), Some("Check nobody: it is not an email address."));
		draft.to = "Sam <sam@a.test> not an address".into();
		assert_eq!(
			send_problem(&draft, &identities).as_deref(),
			Some("Check Sam <sam@a.test> not an address: it is not an email address."),
			"text after the brackets is not dropped"
		);
		draft.to = "sam@a.test".into();
		draft.from = "sales@example.com".into();
		assert_eq!(
			send_problem(&draft, &identities).as_deref(),
			Some("Choose a From address you may send as."),
			"another mailbox's address is not this mailbox's to send as"
		);
		assert_eq!(send_problem(&draft, &[]), None, "not read yet: Kite checks");
		assert_eq!(
			allowed_from("sales@example.com", "m1", &identities).as_deref(),
			Some(identities[0].display().as_str())
		);
		assert_eq!(allowed_from("Owner <OWNER@example.com>", "m1", &identities), None);
		assert_eq!(allowed_from("sales@example.com", "m9", &identities), None, "no identity known for the mailbox");
	}

	#[test]
	fn bounced_recipients_are_named_until_confirmed() {
		let bounced = [
			Bounced { address: "bo@x.test".into(), reason: "bounce".into(), detail: None },
			Bounced { address: "cy@x.test".into(), reason: "complaint".into(), detail: None },
		];
		let mut draft = Draft::new("m1", "owner@example.com", 5);
		draft.to = "Bo <BO@x.test>, ann@x.test".into();
		draft.bcc = "cy@x.test, bo@x.test".into();
		assert_eq!(unconfirmed_bounced(&draft, &bounced), ["bo@x.test", "cy@x.test"]);
		draft.confirmed = vec!["Bo@X.test".into()];
		assert_eq!(unconfirmed_bounced(&draft, &bounced), ["cy@x.test"]);
		assert_eq!(bounced[0].note(), "Mail to bo@x.test bounced before.");
		assert_eq!(bounced[1].note(), "cy@x.test marked earlier mail as spam.");
	}
}
