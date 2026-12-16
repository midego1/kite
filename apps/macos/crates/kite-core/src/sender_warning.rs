//! The reader's sender warning: Kite's `kite:authWarning` (B5, `src/lib/jmap/kite-utils.ts` `authWarningFor`), which
//! the server works out from the authentication results it stored at delivery and from a display name that reuses a
//! trusted contact's at another address. Nothing is checked here: the app shows what Kite says, in the web's words
//! (`src/components/messages/sender-auth-warning.tsx` and `sender-auth-badge.tsx`), and stores it with the body so
//! it shows offline too.

use serde_json::{Value, json};

/// The Email property, asked for only from a Kite that lists it ([`crate::jmap::AUTH_WARNING`]).
pub const PROPERTY: &str = "kite:authWarning";

/// The notice's opening words.
pub const TERM: &str = "This sender couldn't be fully verified";
/// The pill beside the sender of an earlier message of the conversation.
pub const BADGE: &str = "Unverified sender";
/// What the pill says in full (its accessible name).
pub const BADGE_LABEL: &str = "This message didn't fully pass sender authentication checks.";

/// One thing Kite found, most serious first in a [`SenderWarning`].
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Concern {
	DmarcFailed,
	DisplayNameSpoof,
	SpfFailed,
	DkimFailed,
	DkimUnaligned,
	ReplyToMismatch,
}

impl Concern {
	fn parse(name: &str) -> Option<Concern> {
		Some(match name {
			"dmarc_failed" => Concern::DmarcFailed,
			"display_name_spoof" => Concern::DisplayNameSpoof,
			"spf_failed" => Concern::SpfFailed,
			"dkim_failed" => Concern::DkimFailed,
			"dkim_unaligned" => Concern::DkimUnaligned,
			"reply_to_mismatch" => Concern::ReplyToMismatch,
			_ => return None,
		})
	}

	fn name(self) -> &'static str {
		match self {
			Concern::DmarcFailed => "dmarc_failed",
			Concern::DisplayNameSpoof => "display_name_spoof",
			Concern::SpfFailed => "spf_failed",
			Concern::DkimFailed => "dkim_failed",
			Concern::DkimUnaligned => "dkim_unaligned",
			Concern::ReplyToMismatch => "reply_to_mismatch",
		}
	}
}

/// The trusted contact a spoofed display name reuses.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Spoofed {
	None,
	/// A name matched, but this reader may not see the contact's address (Kite sends `true` to anyone without full
	/// access to the mailbox).
	Hidden,
	Contact(String),
}

/// What Kite has to say about a message's sender; a clean message has none.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct SenderWarning {
	/// Most serious first, as Kite orders them.
	pub concerns: Vec<Concern>,
	pub spoofed: Spoofed,
}

impl SenderWarning {
	/// Kite's value (`null`, or `{ concerns, spoofedContact }`). Concerns this build does not know are left out (a
	/// newer Kite may add some); None when none is left.
	pub fn parse(value: &Value) -> Option<SenderWarning> {
		let concerns: Vec<Concern> =
			value.get("concerns")?.as_array()?.iter().filter_map(Value::as_str).filter_map(Concern::parse).collect();
		if concerns.is_empty() {
			return None;
		}
		let spoofed = match value.get("spoofedContact") {
			Some(Value::String(address)) if !address.trim().is_empty() => Spoofed::Contact(address.trim().into()),
			Some(Value::Bool(true)) => Spoofed::Hidden,
			_ => Spoofed::None,
		};
		Some(SenderWarning { concerns, spoofed })
	}

	/// As the cache keeps it (Kite's own shape, so [`SenderWarning::parse`] reads it back).
	pub fn stored(&self) -> String {
		let spoofed = match &self.spoofed {
			Spoofed::None => Value::Null,
			Spoofed::Hidden => Value::Bool(true),
			Spoofed::Contact(address) => Value::String(address.clone()),
		};
		let concerns: Vec<&str> = self.concerns.iter().map(|concern| concern.name()).collect();
		json!({ "concerns": concerns, "spoofedContact": spoofed }).to_string()
	}

	/// A stored value read back; None for nothing stored, or anything this build cannot read.
	pub fn from_stored(stored: Option<&str>) -> Option<SenderWarning> {
		SenderWarning::parse(&serde_json::from_str(stored?).ok()?)
	}

	/// Failing the sender's own domain check, or posing as a contact, is the reader's one red notice; the softer
	/// concerns are a caution (the web's `DANGER_CONCERNS`).
	pub fn danger(&self) -> bool {
		self.concerns.iter().any(|concern| matches!(concern, Concern::DmarcFailed | Concern::DisplayNameSpoof))
	}

	/// Why, one sentence a concern, most serious first.
	pub fn reasons(&self) -> Vec<String> {
		self.concerns.iter().map(|concern| self.reason(*concern)).collect()
	}

	fn reason(&self, concern: Concern) -> String {
		match concern {
			Concern::DmarcFailed => "This message failed DMARC, the check that ties it to the sender's domain.".into(),
			Concern::DisplayNameSpoof => match &self.spoofed {
				// Someone without full access never sees the owner's contact address, only that one matched.
				Spoofed::Contact(contact) => {
					format!("The sender's name matches a contact you know ({contact}), but this address is different.")
				}
				Spoofed::Hidden | Spoofed::None => {
					"The sender's name matches a contact of this mailbox, but this address is different.".into()
				}
			},
			Concern::SpfFailed => {
				"This message failed SPF, the check that confirms the sending server for this domain.".into()
			}
			Concern::DkimFailed => {
				"This message failed DKIM, the signature that proves it wasn't changed on its way here.".into()
			}
			Concern::DkimUnaligned => {
				"This message has a valid signature, but not one issued for the sender's own domain.".into()
			}
			Concern::ReplyToMismatch => {
				"Replies to this message would go to a different domain than it was sent from.".into()
			}
		}
	}

	/// The notice read out whole: its term and every reason.
	pub fn spoken(&self) -> String {
		std::iter::once(format!("{TERM}.")).chain(self.reasons()).collect::<Vec<_>>().join(" ")
	}
}

#[cfg(test)]
mod tests {
	use super::*;

	#[test]
	fn kites_value_is_read_and_kept_as_it_came() {
		assert_eq!(SenderWarning::parse(&Value::Null), None);
		assert_eq!(SenderWarning::parse(&json!({ "concerns": [], "spoofedContact": null })), None);
		assert_eq!(SenderWarning::parse(&json!({ "concerns": ["something_new"] })), None, "only concerns it knows");
		let warning = SenderWarning::parse(&json!({
			"concerns": ["dmarc_failed", "display_name_spoof", "something_new", "reply_to_mismatch"],
			"spoofedContact": "sam@trusted.test",
		}))
		.unwrap();
		assert_eq!(
			warning.concerns,
			[Concern::DmarcFailed, Concern::DisplayNameSpoof, Concern::ReplyToMismatch],
			"in Kite's order"
		);
		assert_eq!(warning.spoofed, Spoofed::Contact("sam@trusted.test".into()));
		assert_eq!(SenderWarning::from_stored(Some(&warning.stored())), Some(warning.clone()));
		assert_eq!(SenderWarning::from_stored(None), None);
		assert_eq!(SenderWarning::from_stored(Some("not json")), None);
		let hidden =
			SenderWarning::parse(&json!({ "concerns": ["display_name_spoof"], "spoofedContact": true })).unwrap();
		assert_eq!(hidden.spoofed, Spoofed::Hidden);
		assert_eq!(SenderWarning::from_stored(Some(&hidden.stored())), Some(hidden));
	}

	#[test]
	fn only_a_failed_domain_check_or_a_copied_name_is_red() {
		let of = |concerns: Value| SenderWarning::parse(&json!({ "concerns": concerns })).unwrap();
		assert!(of(json!(["dmarc_failed"])).danger());
		assert!(of(json!(["display_name_spoof"])).danger());
		for soft in ["spf_failed", "dkim_failed", "dkim_unaligned", "reply_to_mismatch"] {
			assert!(!of(json!([soft])).danger(), "{soft}");
		}
	}

	#[test]
	fn the_reasons_are_the_webs_words() {
		let shown = SenderWarning::parse(&json!({
			"concerns": ["display_name_spoof", "spf_failed"],
			"spoofedContact": "sam@trusted.test",
		}))
		.unwrap();
		assert_eq!(
			shown.reasons(),
			[
				"The sender's name matches a contact you know (sam@trusted.test), but this address is different.",
				"This message failed SPF, the check that confirms the sending server for this domain.",
			]
		);
		let hidden = SenderWarning { spoofed: Spoofed::Hidden, ..shown.clone() };
		assert!(hidden.reasons()[0].starts_with("The sender's name matches a contact of this mailbox"));
		assert!(!hidden.spoken().contains("sam@trusted.test"), "never the address it was not given");
		assert!(shown.spoken().starts_with("This sender couldn't be fully verified. The sender's name"));
	}
}
