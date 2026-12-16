//! Sending a draft (PLAN.md 2.4): the requests and how their answers are read, for the compose sync task.
//!
//! A send is the draft saved on Kite first (the usual replacing save, so Kite holds exactly this version), then
//! `EmailSubmission/set` of that copy ([`submit_request`]). Kite sends at once and removes the draft from Drafts, which
//! is all there is to look at after a send whose answer was lost ([`verify_request`], [`judge_verify`]): Kite keeps no
//! record of a submission (`EmailSubmission/get` lists nothing), and a draft can leave Drafts without being sent (another
//! client deleted it) or stay after it was (Kite failed to remove it). So the check never forgets the draft: either way
//! it comes back to the person, saying what the check found. The network classes are the engine's: a request that
//! never left is asked for again, one that may have reached Kite never is ([`may_have_been_done`]).

use serde_json::{Value, json};

use super::{Bounced, Draft, Identity};
use crate::http::HttpError;
use crate::jmap::{Answer, Call, JmapError};

/// What the person reads when a send's outcome is not known and the draft came back to them.
pub const MAY_NOT_HAVE_BEEN_SENT: &str = "Kite may not have sent this message. Look in Sent before you send it again.";
/// What the person reads when a send's answer was lost and Kite no longer has the draft in Drafts.
pub const PROBABLY_SENT: &str =
	"Kite took this message out of Drafts, so it was most likely sent. Look in Sent before you send it again.";
/// What the person reads when a connected account's server took the message but its last answer was lost (Kite
/// reports it as a refusal starting "Delivery unknown"): no refusal, so never "Not sent:".
pub const DELIVERY_UNKNOWN: &str = "The connected account's server may have sent this message: its answer was lost. \
	Look in that account's Sent folder before you send it again.";
/// What the person reads when Kite holds no copy of the draft to send.
pub const NOT_ON_KITE: &str = "Kite does not have this draft yet. Try sending it again.";

/// Whether Kite may have done what a request asked, from what the request came to (the engine's rule): an answer, a
/// server error or an answer lost on the way back may have; a request that never left, was refused or could not sign
/// in did not.
pub fn may_have_been_done(outcome: &Result<Vec<Answer>, JmapError>) -> bool {
	match outcome {
		Ok(_) => true,
		Err(JmapError::Status(status, _)) => *status >= 500,
		Err(JmapError::Protocol(_)) => true,
		Err(JmapError::Http(error)) => {
			matches!(error, HttpError::Dropped(_) | HttpError::Timeout(_) | HttpError::Body(_) | HttpError::TooLarge(_))
		}
		Err(_) => false,
	}
}

/// Hands Kite's copy of the draft (`server_id`) to `EmailSubmission/set`, as the identity of its From address, with
/// the bounced recipients the person confirmed.
pub fn submit_request(draft: &Draft, server_id: &str) -> Vec<Call> {
	let mut submission = json!({ "emailId": server_id, "identityId": draft.identity_id() });
	if !draft.confirmed.is_empty() {
		submission["confirmedSuppressed"] = json!(draft.confirmed);
	}
	vec![Call::new("EmailSubmission/set", json!({ "create": { "m": submission } }), "u")]
}

/// What a send's answer says.
#[derive(Debug, PartialEq, Eq)]
pub enum Submitted {
	Sent,
	/// Kite refused it for recipients on the bounced list (`invalidRecipients`): those, and Kite's words.
	Bounced(Vec<String>, String),
	/// Kite refused it: why, in plain words.
	Refused(String),
	/// The answer does not say (a `serverFail`, which Kite may give after it sent, or no answer to the send): checked
	/// as a lost answer is, never sent again.
	Unknown,
}

/// Reads the answer to [`submit_request`].
pub fn judge_submit(answers: &[Answer]) -> Submitted {
	let Some(answer) = answers.iter().find(|answer| answer.id == "u") else { return Submitted::Unknown };
	if answer.name == "error" {
		// Kite fails a whole method for what went wrong while it worked, which may be after it sent.
		if answer.error_type() == Some("serverFail") {
			return Submitted::Unknown;
		}
		return Submitted::Refused(describe(&answer.args));
	}
	if answer.args.pointer("/created/m").is_some() {
		return Submitted::Sent;
	}
	let Some(error) = answer.args.pointer("/notCreated/m") else { return Submitted::Unknown };
	if error.get("type").and_then(Value::as_str) == Some("invalidRecipients") {
		let addresses: Vec<String> = error
			.get("invalidRecipients")
			.and_then(Value::as_array)
			.map(|list| list.iter().filter_map(Value::as_str).map(str::to_lowercase).collect())
			.unwrap_or_default();
		return Submitted::Bounced(addresses, describe(error));
	}
	let reason = describe(error);
	// Kite's words for an SMTP send whose final answer was lost: the outcome is unknown, so it is said as such.
	if reason.starts_with("Delivery unknown") {
		return Submitted::Refused(DELIVERY_UNKNOWN.into());
	}
	Submitted::Refused(reason)
}

/// Looks for the copy handed to the send (`server_id`) after its answer was lost: by its id, which names exactly that
/// copy whether or not Kite kept the draft's Message-ID when it was saved.
pub fn verify_request(server_id: &str) -> Vec<Call> {
	vec![Call::new("Email/get", json!({ "ids": [server_id], "properties": ["id"] }), "v")]
}

/// What the check after a lost answer found. Neither is proof: Kite takes a sent draft out of Drafts, but so does
/// another client deleting it, and a send whose cleanup failed leaves it there.
#[derive(Debug, PartialEq, Eq)]
pub enum Verified {
	/// The copy is gone: most likely sent.
	Gone,
	/// The copy is still there: most likely not sent.
	Still,
	/// The answer cannot tell.
	Unknown,
}

/// Reads the answer to [`verify_request`]: gone only when Kite says it does not have that id.
pub fn judge_verify(answers: &[Answer], server_id: &str) -> Verified {
	let Some(answer) = answers.iter().find(|answer| answer.id == "v") else { return Verified::Unknown };
	if answer.name != "Email/get" {
		return Verified::Unknown;
	}
	if answer.list().iter().any(|item| item.get("id").and_then(Value::as_str) == Some(server_id)) {
		return Verified::Still;
	}
	if answer.strings("notFound").iter().any(|id| id == server_id) {
		return Verified::Gone;
	}
	Verified::Unknown
}

/// Asks for the addresses this user may send as.
pub fn identities_request() -> Vec<Call> {
	vec![Call::new("Identity/get", json!({ "ids": null }), "i")]
}

/// Reads `Identity/get`: each identity's mailbox comes from its id (`<mailboxId>~<address>`). None when Kite did not
/// answer with a list.
pub fn parse_identities(answers: &[Answer]) -> Option<Vec<Identity>> {
	let answer = answers.iter().find(|answer| answer.id == "i" && answer.name == "Identity/get")?;
	let list = answer.args.get("list")?.as_array()?;
	Some(
		list.iter()
			.filter_map(|item| {
				let id = item.get("id")?.as_str()?;
				let email = item.get("email")?.as_str()?;
				let (mailbox_id, _) = id.split_once('~')?;
				Some(Identity {
					id: id.to_string(),
					mailbox_id: mailbox_id.to_string(),
					name: item.get("name").and_then(Value::as_str).unwrap_or_default().to_string(),
					email: email.to_string(),
				})
			})
			.collect(),
	)
}

/// Reads `GET /api/suppressions` (`{ suppressions: [{ address, reason, detail }] }`). None for anything else, such as
/// the answer of a Kite that has not applied the table's migration (`migrationPending`).
pub fn parse_bounced(body: &Value) -> Option<Vec<Bounced>> {
	if body.get("migrationPending").and_then(Value::as_bool) == Some(true) {
		return None;
	}
	let list = body.get("suppressions")?.as_array()?;
	Some(
		list.iter()
			.filter_map(|item| {
				Some(Bounced {
					address: item.get("address")?.as_str()?.to_lowercase(),
					reason: item.get("reason").and_then(Value::as_str).unwrap_or("bounce").to_string(),
					detail: item.get("detail").and_then(Value::as_str).map(String::from),
				})
			})
			.collect(),
	)
}

/// A SetError or method error of a send, in plain words.
fn describe(error: &Value) -> String {
	if let Some(description) = error.get("description").and_then(Value::as_str).filter(|text| !text.is_empty()) {
		return description.to_string();
	}
	match error.get("type").and_then(Value::as_str) {
		Some("forbidden") => "Kite does not let this app send from this address.".into(),
		Some("invalidProperties") => "Kite cannot send this draft from that address.".into(),
		Some("invalidRecipients") => "Some recipients are on your bounced list.".into(),
		Some("notFound") => NOT_ON_KITE.into(),
		Some("unknownMethod") => "This Kite cannot send from the app yet.".into(),
		Some(other) => format!("Kite refused to send the message ({other})."),
		None => "Kite refused to send the message.".into(),
	}
}

#[cfg(test)]
mod tests {
	use super::*;

	fn answer(name: &str, args: Value, id: &str) -> Answer {
		Answer { name: name.into(), args, id: id.into() }
	}

	fn draft() -> Draft {
		let mut draft = Draft::new("m1", "Owner <owner@x.test>", 1);
		draft.message_id = "kite.1@x.test".into();
		draft
	}

	#[test]
	fn a_send_names_the_copy_its_identity_and_what_was_confirmed() {
		let mut draft = draft();
		let calls = submit_request(&draft, "e1");
		assert_eq!(calls[0].name, "EmailSubmission/set");
		assert_eq!(calls[0].args, json!({ "create": { "m": { "emailId": "e1", "identityId": "m1~owner@x.test" } } }));
		draft.confirmed = vec!["bo@x.test".into()];
		assert_eq!(calls_confirmed(&submit_request(&draft, "e1")), json!(["bo@x.test"]));
	}

	fn calls_confirmed(calls: &[Call]) -> Value {
		calls[0].args.pointer("/create/m/confirmedSuppressed").cloned().unwrap_or(Value::Null)
	}

	#[test]
	fn a_send_answer_is_sent_bounced_or_refused() {
		let sent = answer("EmailSubmission/set", json!({ "created": { "m": { "id": "s1" } } }), "u");
		assert_eq!(judge_submit(&[sent]), Submitted::Sent);
		let bounced = answer(
			"EmailSubmission/set",
			json!({ "notCreated": { "m": {
				"type": "invalidRecipients", "invalidRecipients": ["Bo@X.test"], "description": "Bo bounced" } } }),
			"u",
		);
		assert_eq!(judge_submit(&[bounced]), Submitted::Bounced(vec!["bo@x.test".into()], "Bo bounced".into()));
		let refused = answer("EmailSubmission/set", json!({ "notCreated": { "m": { "type": "forbidden" } } }), "u");
		assert_eq!(
			judge_submit(&[refused]),
			Submitted::Refused("Kite does not let this app send from this address.".into())
		);
		let older = answer("error", json!({ "type": "unknownMethod" }), "u");
		assert_eq!(judge_submit(&[older]), Submitted::Refused("This Kite cannot send from the app yet.".into()));
	}

	#[test]
	fn a_send_answer_that_does_not_say_is_unknown_not_refused() {
		assert_eq!(judge_submit(&[answer("error", json!({ "type": "serverFail" }), "u")]), Submitted::Unknown);
		assert_eq!(judge_submit(&[]), Submitted::Unknown, "no answer to the send");
		assert_eq!(judge_submit(&[answer("EmailSubmission/set", json!({ "created": {} }), "u")]), Submitted::Unknown);
		let other = answer("error", json!({ "type": "forbidden" }), "u");
		assert!(matches!(judge_submit(&[other]), Submitted::Refused(_)), "a refusal of the method stays one");
	}

	#[test]
	fn after_a_lost_answer_the_copy_sent_is_looked_up_by_its_id() {
		let by_id = verify_request("e1");
		assert_eq!((by_id[0].name.as_str(), &by_id[0].args["ids"]), ("Email/get", &json!(["e1"])));
		let get = |args: Value| judge_verify(&[answer("Email/get", args, "v")], "e1");
		assert_eq!(get(json!({ "list": [], "notFound": ["e1"] })), Verified::Gone);
		assert_eq!(get(json!({ "list": [{ "id": "e1" }], "notFound": [] })), Verified::Still);
		assert_eq!(get(json!({ "list": [], "notFound": [] })), Verified::Unknown, "an answer that names neither");
		assert_eq!(get(json!({ "list": [], "notFound": ["e2"] })), Verified::Unknown);
		assert_eq!(judge_verify(&[answer("error", json!({ "type": "serverFail" }), "v")], "e1"), Verified::Unknown);
		assert_eq!(judge_verify(&[], "e1"), Verified::Unknown);
	}

	#[test]
	fn only_a_request_that_may_have_reached_kite_counts_as_maybe_sent() {
		assert!(may_have_been_done(&Ok(Vec::new())));
		assert!(may_have_been_done(&Err(JmapError::Status(502, String::new()))));
		assert!(may_have_been_done(&Err(JmapError::Status(500, String::new()))), "the first server error");
		assert!(!may_have_been_done(&Err(JmapError::Status(499, String::new()))));
		assert!(may_have_been_done(&Err(JmapError::Http(HttpError::Timeout("read".into())))));
		assert!(may_have_been_done(&Err(JmapError::Protocol("half".into()))));
		assert!(!may_have_been_done(&Err(JmapError::Http(HttpError::Network("refused".into())))));
		assert!(!may_have_been_done(&Err(JmapError::Status(429, String::new()))));
		assert!(!may_have_been_done(&Err(JmapError::InsufficientScope(vec!["mail:send".into()]))));
	}

	#[test]
	fn identities_and_bounced_addresses_are_read_from_kites_answers() {
		let list = answer(
			"Identity/get",
			json!({ "list": [
				{ "id": "m1~a@x.test", "name": "A", "email": "a@x.test" },
				{ "id": "m2~b@y.test", "email": "b@y.test" },
				{ "id": "broken", "email": "c@x.test" }
			] }),
			"i",
		);
		let identities = parse_identities(&[list]).unwrap();
		assert_eq!(identities.len(), 2);
		assert_eq!((identities[1].mailbox_id.as_str(), identities[1].name.as_str()), ("m2", ""));
		assert_eq!(parse_identities(&[answer("error", json!({}), "i")]), None);
		let body = json!({ "suppressions": [
			{ "id": "s1", "address": "Bo@X.test", "reason": "complaint", "detail": null },
			{ "id": "s2", "address": "c@x.test", "reason": "bounce", "detail": "550 5.1.1" }
		] });
		let bounced = parse_bounced(&body).unwrap();
		assert_eq!(bounced[0], Bounced { address: "bo@x.test".into(), reason: "complaint".into(), detail: None });
		assert_eq!(bounced[1].detail.as_deref(), Some("550 5.1.1"));
		assert_eq!(parse_bounced(&json!({ "suppressions": [], "migrationPending": true })), None);
		assert_eq!(parse_bounced(&json!({ "error": "x" })), None);
	}

	/// A connected account's send whose final answer was lost is no refusal: it is said as uncertain.
	#[test]
	fn a_lost_smtp_answer_is_said_as_uncertain() {
		let unknown = answer(
			"EmailSubmission/set",
			json!({ "notCreated": { "m": { "type": "forbidden", "description":
				"Delivery unknown: check the recipient or the provider's Sent folder before sending again" } } }),
			"u",
		);
		assert_eq!(judge_submit(&[unknown]), Submitted::Refused(DELIVERY_UNKNOWN.into()));
	}
}
