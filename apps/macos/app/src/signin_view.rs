//! The sign-in screen (PLAN.md, section 2.1): the person types their Kite's address, the app finds the server and
//! registers itself (off the UI thread), the system's web sign-in sheet shows Kite's own sign-in and consent, and the
//! callback finishes the sign-in (again off the UI thread). The tokens go to the Keychain and the account to
//! `accounts.json`; the shell then opens the mail.

use std::sync::Arc;

use futures::channel::oneshot;
use futures::future::Shared;
use gpui::{
	App, AppContext as _, Context, Entity, EventEmitter, FocusHandle, Focusable, FontWeight, InteractiveElement as _,
	IntoElement, ParentElement as _, Render, Role, SharedString, StatefulInteractiveElement as _, Styled as _, Task,
	Window, div, prelude::FluentBuilder as _, px,
};
use kite_core::account::{SecretStore, load_accounts, save_accounts};
use kite_core::oauth::CALLBACK_SCHEME;
use kite_core::signin::{self, SignedIn};
use kite_glass::Depth;
use kite_glass::kit::{self, ButtonKind};
use kite_mac::AuthSessionError;

use crate::account::KeychainSecrets;
use crate::shell::{AppState, theme};
use crate::text_field::{TextField, TextFieldEvent};

/// What VoiceOver calls the sign-in sheet.
pub(crate) const DIALOG_NAME: &str = "Kite sign-in";

/// What the sign-in sheet says under its title, which VoiceOver reads as text of its own.
pub(crate) const INTRO: &str = "Kite for Mac reads your mail from your own Kite. Your password stays in Kite's sign-in page; the \
	app keeps only a token, in your Keychain.";

/// What the screen tells the shell.
pub enum SignInEvent {
	/// Signed in; with what to say about the account it replaced, when its folder was kept (for sends not settled or
	/// drafts not saved on Kite) or could not be removed.
	SignedIn(SignedIn, Option<String>),
	/// "Look around first": the invented demo mailbox.
	Demo,
}

enum State {
	Idle,
	Working(&'static str),
	Failed(String),
}

pub struct SignInView {
	field: Entity<TextField>,
	state: State,
	task: Option<Task<()>>,
	/// The previous account's engine, still stopping: finishing a sign-in waits for it.
	stopping: Option<Shared<Task<()>>>,
	_submit: gpui::Subscription,
}

impl EventEmitter<SignInEvent> for SignInView {}

impl SignInView {
	/// `message`: why the person must sign in again, if they must. `stopping`: the engine of the account that was
	/// open, while it stops; the sign-in is finished (and replaced accounts deleted) only once it has.
	pub fn new(
		message: Option<String>,
		stopping: Option<Shared<Task<()>>>,
		window: &mut Window,
		cx: &mut Context<Self>,
	) -> SignInView {
		let field = cx.new(|cx| TextField::new("Your Kite address", "mail.example.com or you@example.com", cx));
		let submit = cx.subscribe_in(&field, window, |this, _, event: &TextFieldEvent, window, cx| {
			if *event == TextFieldEvent::Submit {
				this.submit(window, cx);
			}
		});
		field.read(cx).focus_handle(cx).focus(window, cx);
		let state = message.map_or(State::Idle, State::Failed);
		SignInView { field, state, task: None, stopping, _submit: submit }
	}

	fn set_state(&mut self, state: State, cx: &mut Context<Self>) {
		self.state = state;
		cx.notify();
	}

	fn submit(&mut self, _window: &mut Window, cx: &mut Context<Self>) {
		if matches!(self.state, State::Working(_)) {
			return;
		}
		let address = self.field.read(cx).text().trim().to_string();
		if address.is_empty() {
			self.set_state(State::Failed("Type the address of your Kite, or your email address on it.".into()), cx);
			return;
		}
		let state = cx.global::<AppState>();
		let (transport, platform) = (state.transport.clone(), state.platform.clone());
		let stopping = self.stopping.clone();
		self.set_state(State::Working("Looking for your Kite…"), cx);
		self.task = Some(cx.spawn(async move |this, cx| {
			let begun = cx
				.background_executor()
				.spawn({
					let transport = transport.clone();
					async move { signin::begin(&*transport, &address) }
				})
				.await;
			let pending = match begun {
				Ok(pending) => pending,
				Err(error) => {
					this.update(cx, |this, cx| this.set_state(State::Failed(error.to_string()), cx)).ok();
					return;
				}
			};
			this.update(cx, |this, cx| this.set_state(State::Working("Sign in to your Kite in the sheet…"), cx)).ok();
			let (sender, answer) = oneshot::channel();
			let url = pending.url().to_string();
			let sheet_platform = platform.clone();
			cx.update(move |_| {
				sheet_platform.web_sign_in(
					&url,
					CALLBACK_SCHEME,
					Box::new(move |result| {
						sender.send(result).ok();
					}),
				)
			});
			let callback = match answer.await {
				Ok(Ok(callback)) => callback,
				Ok(Err(AuthSessionError::Cancelled)) => {
					this.update(cx, |this, cx| this.set_state(State::Idle, cx)).ok();
					return;
				}
				Ok(Err(error)) => {
					this.update(cx, |this, cx| this.set_state(State::Failed(error.to_string()), cx)).ok();
					return;
				}
				Err(_) => {
					this.update(cx, |this, cx| this.set_state(State::Failed("The sign-in sheet closed.".into()), cx))
						.ok();
					return;
				}
			};
			this.update(cx, |this, cx| this.set_state(State::Working("Signing in…"), cx)).ok();
			// The previous account's engine must have stopped before its folder can be deleted.
			if let Some(stopping) = stopping {
				stopping.await;
			}
			let finished = cx
				.background_executor()
				.spawn(async move {
					let secrets: Arc<dyn SecretStore> = Arc::new(KeychainSecrets(platform));
					let mut accounts = load_accounts();
					let finished = signin::finish(
						transport.clone(),
						secrets.clone(),
						&mut accounts,
						&pending,
						&callback,
						kite_core::dates::now(),
					)
					.map_err(|error| error.to_string())?;
					save_accounts(&accounts).map_err(|error| format!("The account could not be saved: {error}"))?;
					// One account at a time: whoever was signed in before leaves nothing behind on this Mac, but for a
					// folder whose drafts still hold sends, kept for when that account signs in again.
					let mut kept = 0;
					let mut failed = Vec::new();
					for replaced in &finished.replaced {
						match signin::forget(transport.clone(), secrets.clone(), replaced) {
							Ok(signin::Folder::Kept(count)) => kept += count,
							Ok(signin::Folder::Removed) => {}
							Err(error) => {
								eprintln!("[kite] the previous account was not fully removed: {error}");
								failed.push(error.to_string());
							}
						}
					}
					Ok::<_, String>((finished.signed_in, replaced_notice(kept, &failed)))
				})
				.await;
			this.update(cx, |this, cx| match finished {
				Ok((signed_in, kept)) => {
					this.set_state(State::Idle, cx);
					cx.emit(SignInEvent::SignedIn(signed_in, kept));
				}
				Err(error) => this.set_state(State::Failed(error), cx),
			})
			.ok();
		}));
	}

	/// The smoke run and tests: whether a sign-in is under way.
	#[allow(dead_code, reason = "read by the smoke run on macOS")]
	pub fn is_working(&self) -> bool {
		matches!(self.state, State::Working(_))
	}
}

impl Focusable for SignInView {
	fn focus_handle(&self, cx: &App) -> FocusHandle {
		self.field.read(cx).focus_handle(cx)
	}
}

impl Render for SignInView {
	fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
		let theme = theme(window, cx);
		let p = &theme.palette;
		let working = matches!(self.state, State::Working(_));
		let message: Option<(SharedString, bool)> = match &self.state {
			State::Idle => None,
			State::Working(text) => Some(((*text).into(), false)),
			State::Failed(text) => Some((text.clone().into(), true)),
		};
		div().size_full().flex().items_center().justify_center().child(
			kit::sheet(&theme, Depth::Float)
				.id("sign-in")
				.role(Role::Dialog)
				// Not the title's words, which the heading inside says: VoiceOver would read them twice.
				.aria_label(DIALOG_NAME)
				.w(px(400.))
				.p(px(28.))
				.flex()
				.flex_col()
				.gap(px(14.))
				// The title and the words under it are nodes of their own, so VoiceOver reads them in turn (plain text
				// inside an element is not read: docs/voiceover.md).
				.child(
					div()
						.id("sign-in-title")
						.role(Role::Heading)
						.aria_level(1)
						.aria_label("Sign in to Kite")
						.text_size(px(22.))
						.font_weight(FontWeight::BOLD)
						.text_color(p.ink)
						.child("Sign in to Kite"),
				)
				.child(
					div()
						.id("sign-in-intro")
						.role(Role::Label)
						.aria_label(INTRO)
						.text_size(px(13.))
						.text_color(p.ink_2)
						.child(INTRO),
				)
				.child(self.field.clone())
				.when_some(message, |sheet, (text, failed)| {
					sheet.child(
						div()
							.id("sign-in-status")
							.role(if failed { Role::Alert } else { Role::Status })
							.aria_label(text.clone())
							.text_size(px(13.))
							.text_color(if failed { p.warn } else { p.ink_2 })
							.child(text),
					)
				})
				.child(
					div()
						.flex()
						.justify_between()
						.items_center()
						.child(
							// Not while a sign-in is under way: it could still save an account the person never saw open.
							kit::glass_button(&theme, "demo", "Look around first", ButtonKind::Plain)
								.when(working, |button| {
									button.opacity(0.5).aria_description("Unavailable while a sign-in is under way")
								})
								.when(!working, |button| {
									button.on_click(cx.listener(|_, _, _, cx| cx.emit(SignInEvent::Demo)))
								}),
						)
						.child(
							kit::glass_button(
								&theme,
								"sign-in-button",
								if working { "Signing in…" } else { "Sign in" },
								ButtonKind::Primary,
							)
							.when(!working, |button| {
								button.on_click(cx.listener(|this, _, window, cx| this.submit(window, cx)))
							}),
						),
				),
		)
	}
}

/// What the new account's mail says about the accounts its sign-in replaced: the messages kept for them, and a
/// removal that failed, with what failed (drafts that could not be read keep the whole folder: nothing is deleted on
/// a guess). None when each went without a trace.
fn replaced_notice(kept: usize, failed: &[String]) -> Option<String> {
	let mut parts = Vec::new();
	if kept > 0 {
		parts.push(crate::shell::kept_text(kept));
	}
	if let Some(error) = failed.first() {
		parts.push(format!("The account signed in before was not fully removed from this Mac: {error}."));
	}
	(!parts.is_empty()).then(|| parts.join(" "))
}

#[cfg(test)]
mod tests {
	use super::replaced_notice;

	/// A replacing sign-in says what it kept and what it could not remove, never only in a log.
	#[test]
	fn a_replaced_account_is_said() {
		assert_eq!(replaced_notice(0, &[]), None);
		assert!(replaced_notice(2, &[]).unwrap().starts_with("2 messages still being sent"));
		let failed =
			replaced_notice(0, &["the account's mail on this Mac could not be deleted: unreadable".into()]).unwrap();
		assert_eq!(
			failed,
			"The account signed in before was not fully removed from this Mac: the account's mail on this Mac could \
			 not be deleted: unreadable."
		);
		assert!(replaced_notice(1, &["x".into()]).unwrap().contains("1 message still being sent"));
	}
}
