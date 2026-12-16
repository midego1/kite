//! A draft's attachments (phase 4c). The bytes are kept in `drafts.sqlite` with the draft, so a crash or a quit loses
//! no file, and each file is uploaded to Kite once (`/jmap/upload`): the blob id it gets is named by every later save
//! of the draft, until Kite says it no longer has it. The limits are Kite's: the count and size a send accepts
//! (`urn:kite:app` → `compose`) and the size one upload takes (`maxSizeUpload`), with the web composer's words. A file
//! the web would warn about before opening ([`crate::drive::risk`]) carries the same warning on its chip.

use serde_json::{Value, json};

use crate::jmap::{ComposeFacts, DEFAULT_MAX_SIZE_UPLOAD};

/// What a message may carry when Kite does not say: the web's own limits.
pub const DEFAULT_MAX_ATTACHMENTS: u64 = 10;
pub const DEFAULT_MAX_ATTACHMENT_BYTES: u64 = 25_000_000;

/// One file of a draft, without its bytes ([`super::store::DraftStore::attachment_content`] reads them).
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Attachment {
	pub id: String,
	pub draft_id: String,
	pub name: String,
	pub content_type: String,
	pub size: u64,
	/// The upload Kite holds (`up~…`), or None until it is uploaded.
	pub blob_id: Option<String>,
	/// Shown in the body (an image the HTML names by `cid:`), as a forwarded message's images are.
	pub inline: bool,
	pub cid: Option<String>,
}

impl Attachment {
	/// Why the web would not open this file directly, for its chip; None for an ordinary file.
	pub fn risk(&self) -> Option<&'static str> {
		crate::drive::risk::risk(&self.name, &self.content_type)
	}

	/// The part of the Email a save creates (RFC 8621 §4.1.4).
	pub fn email_part(&self) -> Option<Value> {
		let blob_id = self.blob_id.as_deref()?;
		let mut part = json!({
			"blobId": blob_id,
			"name": self.name,
			"type": self.content_type,
			"disposition": if self.inline { "inline" } else { "attachment" },
		});
		if let Some(cid) = &self.cid {
			part["cid"] = json!(cid);
		}
		Some(part)
	}
}

/// A file being added: from a file the person picked or dropped, or from the message a forward carries on.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct NewAttachment {
	pub name: String,
	pub content_type: String,
	pub bytes: Vec<u8>,
	pub inline: bool,
	pub cid: Option<String>,
}

impl NewAttachment {
	/// A file the person attached, its type read from its name.
	pub fn file(name: &str, bytes: Vec<u8>) -> NewAttachment {
		NewAttachment {
			name: clean_name(name),
			content_type: crate::drive::upload::content_type(name).to_string(),
			bytes,
			inline: false,
			cid: None,
		}
	}
}

/// A file name as a message carries it: the last part of a path, without control characters, never empty.
pub fn clean_name(name: &str) -> String {
	let base = name.rsplit(['/', '\\']).next().unwrap_or_default();
	let clean: String = base.chars().filter(|character| !character.is_control()).collect();
	let clean = clean.trim();
	if clean.is_empty() { "attachment".into() } else { clean.chars().take(255).collect() }
}

/// What a draft's files must fit in.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Limits {
	pub max_count: u64,
	/// Each file, and all of them together (the administrator's outgoing limit).
	pub max_bytes: u64,
	/// Each file, as one upload.
	pub max_upload: u64,
}

impl Default for Limits {
	fn default() -> Limits {
		Limits {
			max_count: DEFAULT_MAX_ATTACHMENTS,
			max_bytes: DEFAULT_MAX_ATTACHMENT_BYTES,
			max_upload: DEFAULT_MAX_SIZE_UPLOAD,
		}
	}
}

impl Limits {
	/// The limits of a session: its composer facts (when Kite gives them) and its upload size.
	pub fn of(facts: Option<&ComposeFacts>, max_size_upload: u64) -> Limits {
		let defaults = Limits::default();
		Limits {
			max_count: facts.map_or(defaults.max_count, |facts| u64::from(facts.max_attachments)),
			max_bytes: facts.map_or(defaults.max_bytes, |facts| facts.max_attachment_bytes),
			max_upload: max_size_upload,
		}
	}

	/// The largest one file may be.
	pub fn per_file(&self) -> u64 {
		self.max_bytes.min(self.max_upload)
	}

	/// What is wrong with adding files of `adding` bytes to files of `current` bytes, in the web composer's words;
	/// None when they fit.
	pub fn refusal(&self, current: &[u64], adding: &[u64]) -> Option<String> {
		if (current.len() + adding.len()) as u64 > self.max_count {
			return Some(format!("A message can include at most {} attachments", self.max_count));
		}
		if adding.iter().any(|size| *size > self.per_file()) {
			return Some(format!("Each attachment must be {} or smaller", megabytes(self.per_file())));
		}
		let total: u64 = current.iter().chain(adding).sum();
		(total > self.max_bytes).then(|| format!("Attachments must total {} or less", megabytes(self.max_bytes)))
	}
}

/// Bytes as whole megabytes, rounded down so the number shown is never more than fits.
pub fn megabytes(bytes: u64) -> String {
	format!("{} MB", (bytes / 1_000_000).max(1))
}

/// A file size for a chip.
pub fn size_text(bytes: u64) -> String {
	crate::drive::size_text(i64::try_from(bytes).unwrap_or(i64::MAX))
}

#[cfg(test)]
mod tests {
	use super::*;

	#[test]
	fn the_limits_are_the_webs_and_say_so_in_its_words() {
		let limits = Limits { max_count: 10, max_bytes: 25_000_000, max_upload: 10 * 1024 * 1024 };
		assert_eq!(limits.per_file(), 10 * 1024 * 1024, "one upload is the smaller limit");
		assert_eq!(limits.refusal(&[], &[1_000; 10]), None);
		assert_eq!(
			limits.refusal(&[1_000; 9], &[1_000, 1_000]),
			Some("A message can include at most 10 attachments".into())
		);
		assert_eq!(limits.refusal(&[], &[11_000_000]), Some("Each attachment must be 10 MB or smaller".into()));
		assert_eq!(
			limits.refusal(&[9_000_000, 9_000_000], &[8_000_000]),
			Some("Attachments must total 25 MB or less".into())
		);
		assert_eq!(limits.refusal(&[9_000_000, 9_000_000], &[7_000_000]), None, "exactly the limit fits");
	}

	#[test]
	fn the_limits_come_from_the_session() {
		let facts = ComposeFacts {
			undo_send_seconds: 5,
			max_attachments: 3,
			max_attachment_bytes: 4_000_000,
			confirm_suppressed: true,
		};
		assert_eq!(
			Limits::of(Some(&facts), 10_485_760),
			Limits { max_count: 3, max_bytes: 4_000_000, max_upload: 10_485_760 }
		);
		assert_eq!(Limits::of(None, 1_000).max_count, DEFAULT_MAX_ATTACHMENTS);
		assert_eq!(Limits::of(Some(&facts), 10_485_760).per_file(), 4_000_000);
	}

	#[test]
	fn a_file_is_named_and_typed_as_a_message_carries_it() {
		let file = NewAttachment::file("/Users/ada/Plans\u{7}.pdf", vec![1]);
		assert_eq!((file.name.as_str(), file.content_type.as_str()), ("Plans.pdf", "application/pdf"));
		assert_eq!(clean_name("  "), "attachment");
		let attachment = Attachment {
			id: "a1".into(),
			draft_id: "d".into(),
			name: "setup.exe".into(),
			content_type: "application/octet-stream".into(),
			size: 4,
			blob_id: None,
			inline: false,
			cid: None,
		};
		assert_eq!(attachment.risk(), Some("it can run a program"));
		assert_eq!(attachment.email_part(), None, "not uploaded yet");
		let image = Attachment {
			name: "logo.png".into(),
			content_type: "image/png".into(),
			blob_id: Some("up~upl_1".into()),
			inline: true,
			cid: Some("logo@x".into()),
			..attachment
		};
		assert_eq!(image.risk(), None);
		assert_eq!(
			image.email_part().unwrap(),
			json!({ "blobId": "up~upl_1", "name": "logo.png", "type": "image/png", "disposition": "inline", "cid": "logo@x" })
		);
	}
}
