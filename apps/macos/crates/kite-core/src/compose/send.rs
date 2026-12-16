//! Sending a draft (PLAN.md 2.4): the requests and how their answers are read, for the compose sync task.
//!
//! A send is the draft saved on Kite first (the usual replacing save, so Kite holds exactly this version), then
//! `EmailSubmission/set` of that copy ([`submit_request`]). Kite sends at once and removes the draft from Drafts, which
//! is what tells a send whose answer was lost: the draft still in Drafts was not sent, a draft gone from it was
//! ([`verify_request`], [`judge_verify`]). The network classes are the engine's: a request that never left is asked
//! for again, one that may have reached Kite never is ([`may_have_been_done`]).

use serde_json::{Value, json};

use super::{Bounced, Draft, Identity};
use crate::http::HttpError;
use crate::jmap::{Answer, Call, JmapError};

/// What the person reads when a send's outcome is not known and the draft came back to them.
pub const MAY_NOT_HAVE_BEEN_SENT: &str = "Kite may not have sent this message. Look in Sent before you send it again.";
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
}

/// Reads the answer to [`submit_request`].
pub fn judge_submit(answers: &[Answer]) -> Submitted {
	let Some(answer) = answers.iter().find(|answer| answer.id == "u") else {
		return Submitted::Refused("Kite did not answer the send.".into());
	};
	if answer.name == "error" {
		return Submitted::Refused(describe(&answer.args));
	}
	if answer.args.pointer("/created/m").is_some() {
		return Submitted::Sent;
	}
	let Some(error) = answer.args.pointer("/notCreated/m") else {
		return Submitted::Refused("Kite did not send the message.".into());
	};
	if error.get("type").and_then(Value::as_str) == Some("invalidRecipients") {
		let addresses: Vec<String> = error
			.get("invalidRecipients")
			.and_then(Value::as_array)
			.map(|list| list.iter().filter_map(Value::as_str).map(str::to_lowercase).collect())
			.unwrap_or_default();
		return Submitted::Bounced(addresses, describe(error));
	}
	Submitted::Refused(describe(error))
}

/// Looks for the draft on Kite after a send whose answer was lost: by its Message-ID in the mailbox's Drafts, or, on a
/// Kite that does not keep it, by the id of the copy handed to the send.
pub fn verify_request(draft: &Draft, server_id: Option<&str>, supports: bool) -> Vec<Call> {
	if supports {
		let filter = json!({ "inMailbox": draft.drafts_mailbox(), "header": ["Message-ID", draft.message_id] });
		return vec![Call::new("Email/query", json!({ "filter": filter }), "v")];
	}
	vec![Call::new("Email/get", json!({ "ids": [server_id.unwrap_or_default()], "properties": ["id"] }), "v")]
}

/// What the check after a lost answer found.
#[derive(Debug, PartialEq, Eq)]
pub enum Verified {
	/// The draft is gone from Drafts: the send took it.
	Sent,
	/// The draft is still in Drafts: the send did not happen, or did not finish.
	NotSent,
	/// The answer cannot tell.
	Unknown,
}

/// Reads the answer to [`verify_request`].
pub fn judge_verify(answers: &[Answer]) -> Verified {
	let Some(answer) = answers.iter().find(|answer| answer.id == "v") else { return Verified::Unknown };
	if answer.name == "error" {
		return Verified::Unknown;
	}
	let found = if answer.name == "Email/query" {
		answer.args.get("ids").and_then(Value::as_array).map(Vec::len)
	} else {
		answer.args.get("list").and_then(Value::as_array).map(Vec::len)
	};
	match found {
		Some(0) => Verified::Sent,
		Some(_) => Verified::NotSent,
		None => Verified::Unknown,
	}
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
		assert!(matches!(judge_submit(&[]), Submitted::Refused(_)));
	}

	#[test]
	fn after_a_lost_answer_a_draft_gone_from_drafts_was_sent() {
		let draft = draft();
		let query = verify_request(&draft, Some("e1"), true);
		assert_eq!(
			query[0].args["filter"],
			json!({ "inMailbox": "m1~drafts", "header": ["Message-ID", "kite.1@x.test"] })
		);
		let by_id = verify_request(&draft, Some("e1"), false);
		assert_eq!(by_id[0].args["ids"], json!(["e1"]));
		assert_eq!(judge_verify(&[answer("Email/query", json!({ "ids": [] }), "v")]), Verified::Sent);
		assert_eq!(judge_verify(&[answer("Email/query", json!({ "ids": ["e1"] }), "v")]), Verified::NotSent);
		assert_eq!(
			judge_verify(&[answer("Email/get", json!({ "list": [], "notFound": ["e1"] }), "v")]),
			Verified::Sent
		);
		assert_eq!(judge_verify(&[answer("Email/get", json!({ "list": [{ "id": "e1" }] }), "v")]), Verified::NotSent);
		assert_eq!(judge_verify(&[answer("error", json!({ "type": "serverFail" }), "v")]), Verified::Unknown);
		assert_eq!(judge_verify(&[]), Verified::Unknown);
	}

	#[test]
	fn only_a_request_that_may_have_reached_kite_counts_as_maybe_sent() {
		assert!(may_have_been_done(&Ok(Vec::new())));
		assert!(may_have_been_done(&Err(JmapError::Status(502, String::new()))));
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
}
