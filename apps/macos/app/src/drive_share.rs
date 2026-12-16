//! Drive's "Share…" and "Copy Link" (PLAN.md 7.4, D2), exactly as the web allows them (`drive-share-dialog.tsx`):
//!
//! - **People.** Who has the item, and the accounts it can be shared with (`GET …/shares`). The owner gives view or
//!   edit and takes any share back; an editor gives and takes back view only. A share goes to an address: a name
//!   typed stands for one only when exactly one account has it, and every share shows its address.
//! - **Public links.** The owner's only: the live links with when they end, a new one for 1 day up to the most the
//!   install allows (a week unless it allows less; none when an admin turned links off), with a password if wanted.
//!   A link's address is shown when it is made and whenever the server can say it again; Copy puts it on the
//!   clipboard. Revoke ends it. A link is made only by Create Link: "Copy Link" copies a live one, and with none it
//!   asks for Create Link (the new link is then copied).
//!
//! Nothing here is shown before the server said it: sharing is not undone with ⌘Z but here, by taking it back.

use gpui::{
	App, AppContext as _, ClipboardItem, Context, Entity, EventEmitter, FocusHandle, Focusable, FontWeight,
	InteractiveElement as _, IntoElement, ParentElement as _, Render, Role, SharedString,
	StatefulInteractiveElement as _, Styled as _, Subscription, Task, Window, div, prelude::FluentBuilder as _, px,
};
use kite_core::calendar::{Zone, layout};
use kite_core::drive::Item;
use kite_core::drive::api::{Allowed, ApiError, Candidate, DriveApi, Link, Links, Share, Sharing};
use kite_glass::kit::{self, ButtonKind};

use crate::drive_view::write::{WriteError, refusal_text, request};
use crate::shell::theme;
use crate::text_field::{TextField, TextFieldEvent};

/// How long a new link lasts unless the install allows less.
const LINK_DAYS: i64 = 7;
/// Candidates offered under the address field.
const CANDIDATES_SHOWN: usize = 5;

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum ShareEvent {
	Close,
	/// Who has the item changed (Drive checks the place again, for its "Shared" mark).
	Changed,
	/// "Copy Link" is done: the toast says this.
	Copied(String),
}

pub struct ShareSheet {
	api: DriveApi,
	item: Item,
	allowed: Allowed,
	focus: FocusHandle,
	/// Opened by "Copy Link": copies a live link once the links are read, else the one Create Link makes.
	copy: bool,
	sharing: Option<Sharing>,
	links: Option<Links>,
	email: Entity<TextField>,
	role: &'static str,
	days: Entity<TextField>,
	password: Entity<TextField>,
	/// The link just made, whose address is shown.
	made: Option<Link>,
	problem: Option<String>,
	busy: bool,
	_tasks: Vec<Task<()>>,
	_subscriptions: Vec<Subscription>,
}

impl EventEmitter<ShareEvent> for ShareSheet {}

impl ShareSheet {
	pub fn new(api: DriveApi, item: Item, copy: bool, window: &mut Window, cx: &mut Context<Self>) -> ShareSheet {
		let email = cx.new(|cx| TextField::new("Share with", "Name or address", cx));
		let days = cx.new(|cx| TextField::new("Days the link works", "7", cx));
		let password = cx.new(|cx| TextField::new("Link password", "Password (optional)", cx));
		let mut subscriptions = Vec::new();
		for field in [&email, &days, &password] {
			subscriptions.push(cx.subscribe_in(
				field,
				window,
				|sheet: &mut ShareSheet, field, event: &TextFieldEvent, _, cx| match event {
					TextFieldEvent::Cancel => cx.emit(ShareEvent::Close),
					TextFieldEvent::Submit if *field == sheet.email => sheet.add_share(cx),
					TextFieldEvent::Submit => sheet.make_link(cx),
					TextFieldEvent::Changed => cx.notify(),
					_ => {}
				},
			));
		}
		let focus = cx.focus_handle();
		if copy {
			window.focus(&focus, cx);
		} else {
			let field = email.read(cx).focus_handle(cx);
			window.focus(&field, cx);
		}
		let mut sheet = ShareSheet {
			allowed: Allowed::of(&item),
			api,
			item,
			focus,
			copy,
			sharing: None,
			links: None,
			email,
			role: "view",
			days,
			password,
			made: None,
			problem: None,
			busy: false,
			_tasks: Vec::new(),
			_subscriptions: subscriptions,
		};
		sheet.read(window, cx);
		sheet
	}

	/// Reads who has the item and its links.
	fn read(&mut self, window: &mut Window, cx: &mut Context<Self>) {
		let (id, links) = (self.item.id.clone(), self.allowed.links);
		let answer = request(
			self.api.clone(),
			move |api| -> Result<(Sharing, Option<Links>), ApiError> {
				Ok((api.sharing(&id)?, if links { Some(api.links(&id)?) } else { None }))
			},
			cx,
		);
		self._tasks.push(cx.spawn_in(window, async move |this, cx| {
			let result = answer.await.unwrap_or(Err(ApiError::Server(0)));
			this.update_in(cx, |sheet, window, cx| {
				match result {
					Ok((sharing, links)) => {
						if let Some(links) = &links {
							let days = links.max_days.clamp(1, LINK_DAYS);
							sheet.days.update(cx, |field, cx| field.set_text(&days.to_string(), cx));
						}
						sheet.sharing = Some(sharing);
						sheet.links = links;
						if sheet.copy {
							sheet.copy_any(window, cx);
						}
					}
					Err(error) => sheet.fail(error, cx),
				}
				cx.notify();
			})
			.ok();
		}));
	}

	fn fail(&mut self, error: ApiError, cx: &mut Context<Self>) {
		self.busy = false;
		self.problem = Some(refusal_text(&WriteError::Api(error), &self.item.name));
		cx.notify();
	}

	/// Runs a request that answers the item's shares, which replace the ones shown.
	fn shares(
		&mut self,
		work: impl FnOnce(&DriveApi) -> Result<Vec<Share>, ApiError> + Send + 'static,
		cx: &mut Context<Self>,
	) {
		if self.busy {
			return;
		}
		self.busy = true;
		self.problem = None;
		let answer = request(self.api.clone(), work, cx);
		self._tasks.push(cx.spawn(async move |this, cx| {
			let result = answer.await.unwrap_or(Err(ApiError::Server(0)));
			this.update(cx, |sheet, cx| {
				sheet.busy = false;
				match result {
					Ok(shares) => {
						if let Some(sharing) = &mut sheet.sharing {
							sharing.shares = shares;
						}
						cx.emit(ShareEvent::Changed);
					}
					Err(error) => sheet.fail(error, cx),
				}
				cx.notify();
			})
			.ok();
		}));
		cx.notify();
	}

	fn add_share(&mut self, cx: &mut Context<Self>) {
		let email = self.email.read(cx).text().trim().to_string();
		if email.is_empty() {
			return;
		}
		let candidates = self.sharing.as_ref().map_or(&[][..], |sharing| &sharing.candidates[..]);
		let email = match recipient(&email, candidates) {
			Ok(email) => email,
			Err(problem) => {
				self.problem = Some(problem);
				cx.notify();
				return;
			}
		};
		let (id, role) = (self.item.id.clone(), self.role);
		self.email.update(cx, |field, cx| field.set_text("", cx));
		self.shares(move |api| api.share(&id, &email, role), cx);
	}

	fn set_role(&mut self, share: &Share, role: &'static str, cx: &mut Context<Self>) {
		let (id, email) = (self.item.id.clone(), share.email.clone());
		self.shares(move |api| api.share(&id, &email, role), cx);
	}

	fn remove(&mut self, share: &Share, cx: &mut Context<Self>) {
		let (id, share_id) = (self.item.id.clone(), share.id.clone());
		self.shares(move |api| api.unshare(&id, &share_id), cx);
	}

	/// Whether the person may take this share back (the owner any, an editor the view ones).
	fn may_remove(&self, share: &Share) -> bool {
		self.allowed.grant_edit || share.role == "view"
	}

	fn make_link(&mut self, cx: &mut Context<Self>) {
		let Some(links) = &self.links else { return };
		if self.busy || links.max_days <= 0 {
			return;
		}
		let days =
			self.days.read(cx).text().trim().parse::<i64>().ok().filter(|days| (1..=links.max_days).contains(days));
		let Some(days) = days else {
			self.problem = Some(format!("A link works for 1 to {} days.", links.max_days));
			cx.notify();
			return;
		};
		let password = self.password.read(cx).text().to_string();
		self.create(days, password, cx);
	}

	fn create(&mut self, days: i64, password: String, cx: &mut Context<Self>) {
		self.busy = true;
		self.problem = None;
		let id = self.item.id.clone();
		let answer = request(
			self.api.clone(),
			move |api| -> Result<(Link, Links), ApiError> {
				let link = api.create_link(&id, days, Some(&password))?;
				Ok((link, api.links(&id)?))
			},
			cx,
		);
		self._tasks.push(cx.spawn(async move |this, cx| {
			let result = answer.await.unwrap_or(Err(ApiError::Server(0)));
			this.update(cx, |sheet, cx| {
				sheet.busy = false;
				match result {
					Ok((link, links)) => {
						sheet.password.update(cx, |field, cx| field.set_text("", cx));
						sheet.links = Some(links);
						cx.emit(ShareEvent::Changed);
						if sheet.copy {
							sheet.copy_link(&link, cx);
						}
						sheet.made = Some(link);
					}
					Err(error) => sheet.fail(error, cx),
				}
				cx.notify();
			})
			.ok();
		}));
		cx.notify();
	}

	/// "Copy Link": a live link whose address the server says; with none, the sheet asks for Create Link (as the
	/// web, which makes a public link only when asked), and the link it makes is copied.
	fn copy_any(&mut self, window: &mut Window, cx: &mut Context<Self>) {
		let Some(links) = &self.links else { return };
		match copy_plan(links) {
			CopyPlan::Copy(link) => self.copy_link(&link, cx),
			CopyPlan::Off => {
				self.copy = false;
				self.problem = Some("Public links are turned off on this Kite.".into());
			}
			CopyPlan::Ask => {
				self.problem = Some(format!(
					"{} has no link to copy. Choose how long a new one works, then Create Link to make and copy it.",
					self.item.name
				));
				let field = self.days.read(cx).focus_handle(cx);
				window.focus(&field, cx);
			}
		}
	}

	fn copy_link(&mut self, link: &Link, cx: &mut Context<Self>) {
		let Some(url) = &link.url else { return };
		cx.write_to_clipboard(ClipboardItem::new_string(url.clone()));
		let until = link.expires_at.map(date_text).map(|date| format!(" It works until {date}.")).unwrap_or_default();
		let text = format!("Copied the link to {}.{until}", self.item.name);
		if self.copy {
			cx.emit(ShareEvent::Copied(text));
		} else {
			self.problem = Some(text);
			cx.notify();
		}
	}

	fn revoke(&mut self, link: &Link, cx: &mut Context<Self>) {
		if self.busy {
			return;
		}
		self.busy = true;
		let (id, link_id) = (self.item.id.clone(), link.id.clone());
		let answer = request(
			self.api.clone(),
			move |api| -> Result<Links, ApiError> {
				api.revoke_link(&link_id)?;
				api.links(&id)
			},
			cx,
		);
		self._tasks.push(cx.spawn(async move |this, cx| {
			let result = answer.await.unwrap_or(Err(ApiError::Server(0)));
			this.update(cx, |sheet, cx| {
				sheet.busy = false;
				match result {
					Ok(links) => {
						sheet.links = Some(links);
						sheet.made = None;
						cx.emit(ShareEvent::Changed);
					}
					Err(error) => sheet.fail(error, cx),
				}
				cx.notify();
			})
			.ok();
		}));
		cx.notify();
	}
}

/// What "Copy Link" does with an item's links.
#[derive(Clone, Debug, PartialEq, Eq)]
enum CopyPlan {
	/// Copy this live link.
	Copy(Link),
	/// None can be said again: ask for Create Link.
	Ask,
	/// An admin turned links off.
	Off,
}

fn copy_plan(links: &Links) -> CopyPlan {
	if let Some(link) = links.links.iter().find(|link| link.active && link.url.is_some()) {
		CopyPlan::Copy(link.clone())
	} else if links.max_days <= 0 {
		CopyPlan::Off
	} else {
		CopyPlan::Ask
	}
}

/// The address a share goes to: an address as typed, a name only when exactly one account has it.
fn recipient(typed: &str, candidates: &[Candidate]) -> Result<String, String> {
	if typed.contains('@') {
		return Ok(typed.to_string());
	}
	let mut named = candidates.iter().filter(|candidate| candidate.name.eq_ignore_ascii_case(typed));
	match (named.next(), named.next()) {
		(Some(one), None) => Ok(one.email.clone()),
		(Some(_), Some(_)) => Err(format!("More than one person is called {typed}. Type the address.")),
		(None, _) => Err(format!("No one called {typed} has Drive here. Type the address.")),
	}
}

/// A share's row: the name with the address, or the address alone.
fn share_label(share: &Share) -> String {
	if share.name.is_empty() { share.email.clone() } else { format!("{} ({})", share.name, share.email) }
}

fn date_text(ms: i64) -> String {
	layout::date_of(Zone::system(), ms).format("%-d %b %Y").to_string()
}

fn role_text(role: &str) -> &'static str {
	if role == "edit" { "Can edit" } else { "Can view" }
}

impl Focusable for ShareSheet {
	fn focus_handle(&self, _: &App) -> FocusHandle {
		self.focus.clone()
	}
}

impl Render for ShareSheet {
	fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
		let theme = theme(window, cx);
		let p = &theme.palette;
		let heading = SharedString::from(format!("Share {}", self.item.name));
		let section = |title: &'static str| {
			div().pt(px(6.)).text_size(px(12.)).font_weight(FontWeight::SEMIBOLD).text_color(p.ink_2).child(title)
		};
		let small = |text: String| div().text_size(px(12.)).text_color(p.ink_2).child(SharedString::from(text));
		let mut body = div().flex().flex_col().gap(px(8.));

		// People.
		body = body.child(section("People"));
		match &self.sharing {
			None if self.problem.is_none() => body = body.child(small("Reading who has it…".into())),
			None => {}
			Some(sharing) => {
				if sharing.shares.is_empty() {
					body = body.child(small("Only you have it.".into()));
				}
				for (index, share) in sharing.shares.iter().enumerate() {
					let who = share_label(share);
					let other = if share.role == "edit" { "view" } else { "edit" };
					let (changed, removed) = (share.clone(), share.clone());
					body = body.child(
						div()
							.id(("drive-share-person", index))
							.role(Role::Group)
							.aria_label(SharedString::from(format!("{who}, {}", role_text(&share.role))))
							.flex()
							.items_center()
							.gap(px(8.))
							.text_size(px(13.))
							.child(div().flex_1().min_w_0().truncate().child(SharedString::from(who)))
							.child(div().text_color(p.ink_2).child(role_text(&share.role)))
							.when(self.allowed.grant_edit, |row| {
								row.child(
									kit::glass_button(
										&theme,
										("drive-share-role", index),
										if other == "edit" { "Let Edit" } else { "View Only" },
										ButtonKind::Plain,
									)
									.on_click(cx.listener(move |sheet, _, _, cx| sheet.set_role(&changed, other, cx))),
								)
							})
							.when(self.may_remove(share), |row| {
								row.child(
									kit::glass_button(
										&theme,
										("drive-share-remove", index),
										"Remove",
										ButtonKind::Plain,
									)
									.on_click(cx.listener(move |sheet, _, _, cx| sheet.remove(&removed, cx))),
								)
							}),
					);
				}
				let typed = self.email.read(cx).text().trim().to_lowercase();
				let offered: Vec<_> = sharing
					.candidates
					.iter()
					.filter(|candidate| {
						!typed.is_empty()
							&& (candidate.email.to_lowercase().starts_with(&typed)
								|| candidate.name.to_lowercase().split(' ').any(|word| word.starts_with(&typed)))
							&& !sharing.shares.iter().any(|share| share.email.eq_ignore_ascii_case(&candidate.email))
					})
					.take(CANDIDATES_SHOWN)
					.cloned()
					.collect();
				let role = self.role;
				body = body.child(
					div()
						.flex()
						.items_center()
						.gap(px(8.))
						.child(div().flex_1().child(self.email.clone()))
						.child(
							kit::glass_button(&theme, "drive-share-as", role_text(role), ButtonKind::Plain)
								.aria_label(SharedString::from(format!("Share as: {}", role_text(role))))
								.on_click(cx.listener(|sheet, _, _, cx| {
									// Edit is the owner's to give.
									sheet.role =
										if sheet.role == "view" && sheet.allowed.grant_edit { "edit" } else { "view" };
									cx.notify();
								})),
						)
						.child(
							kit::glass_button(&theme, "drive-share-add", "Share", ButtonKind::Primary)
								.on_click(cx.listener(|sheet, _, _, cx| sheet.add_share(cx))),
						),
				);
				for (index, candidate) in offered.into_iter().enumerate() {
					let label = if candidate.name.is_empty() {
						candidate.email.clone()
					} else {
						format!("{} ({})", candidate.name, candidate.email)
					};
					let email = candidate.email.clone();
					body = body.child(
						div()
							.id(("drive-share-candidate", index))
							.role(Role::Button)
							.aria_label(SharedString::from(label.clone()))
							.cursor_pointer()
							.text_size(px(12.))
							.text_color(p.ink_2)
							.child(SharedString::from(label))
							.on_click(cx.listener(move |sheet, _, _, cx| {
								sheet.email.update(cx, |field, cx| field.set_text(&email, cx));
								cx.notify();
							})),
					);
				}
			}
		}

		// Public links.
		if self.allowed.links {
			body = body.child(section("Public links"));
			match &self.links {
				None => {}
				Some(links) if links.max_days <= 0 => {
					body = body.child(small("Public links are turned off on this Kite.".into()));
				}
				Some(links) => {
					for (index, link) in links.links.iter().filter(|link| link.active).enumerate() {
						let mut words = vec![match link.expires_at {
							Some(at) => format!("Until {}", date_text(at)),
							None => "No end".into(),
						}];
						if link.has_password {
							words.push("password".into());
						}
						words.push(match link.downloads {
							1 => "1 download".into(),
							count => format!("{count} downloads"),
						});
						let (copied, revoked) = (link.clone(), link.clone());
						body = body.child(
							div()
								.id(("drive-share-link", index))
								.role(Role::Group)
								.aria_label(SharedString::from(words.join(", ")))
								.flex()
								.items_center()
								.gap(px(8.))
								.text_size(px(13.))
								.child(div().flex_1().min_w_0().truncate().child(SharedString::from(words.join(" · "))))
								.when(link.url.is_some(), |row| {
									row.child(
										kit::glass_button(
											&theme,
											("drive-share-copy", index),
											"Copy",
											ButtonKind::Plain,
										)
										.on_click(cx.listener(move |sheet, _, _, cx| sheet.copy_link(&copied, cx))),
									)
								})
								.child(
									kit::glass_button(
										&theme,
										("drive-share-revoke", index),
										"Revoke",
										ButtonKind::Plain,
									)
									.on_click(cx.listener(move |sheet, _, _, cx| sheet.revoke(&revoked, cx))),
								),
						);
					}
					if let Some(url) = self.made.as_ref().and_then(|link| link.url.clone()) {
						body = body.child(
							div()
								.id("drive-share-made")
								.role(Role::Status)
								.aria_label(SharedString::from(format!("New link: {url}")))
								.text_size(px(12.))
								.child(SharedString::from(format!("New link: {url}"))),
						);
					}
					body = body.child(
						div()
							.flex()
							.items_center()
							.gap(px(8.))
							.child(div().w(px(56.)).child(self.days.clone()))
							.child(small(format!("days (at most {})", links.max_days)))
							.child(div().flex_1().child(self.password.clone()))
							.child(
								kit::glass_button(&theme, "drive-share-new-link", "Create Link", ButtonKind::Plain)
									.on_click(cx.listener(|sheet, _, _, cx| sheet.make_link(cx))),
							),
					);
				}
			}
		}

		kit::sheet(&theme, kite_glass::Depth::Float)
			.id("drive-share")
			.role(Role::Dialog)
			.aria_label(heading.clone())
			.track_focus(&self.focus)
			.w(px(480.))
			.max_h(px(560.))
			.p(px(18.))
			.flex()
			.flex_col()
			.gap(px(10.))
			.text_color(p.ink)
			.child(div().text_size(px(15.)).font_weight(FontWeight::BOLD).truncate().child(heading))
			.child(div().id("drive-share-body").flex_1().min_h_0().overflow_y_scroll().child(body))
			.when_some(self.problem.clone(), |sheet, problem| {
				sheet.child(
					div()
						.id("drive-share-problem")
						.role(Role::Status)
						.aria_label(SharedString::from(problem.clone()))
						.text_size(px(12.))
						.text_color(p.ink_2)
						.child(SharedString::from(problem)),
				)
			})
			.child(
				div().flex().justify_end().child(
					kit::glass_button(&theme, "drive-share-done", "Done", ButtonKind::Plain)
						.on_click(cx.listener(|_, _, _, cx| cx.emit(ShareEvent::Close))),
				),
			)
	}
}

#[cfg(test)]
mod tests {
	use super::*;

	fn person(name: &str, email: &str) -> Candidate {
		Candidate { id: email.into(), name: name.into(), email: email.into() }
	}

	fn link(id: &str, url: Option<&str>, active: bool) -> Link {
		Link {
			id: id.into(),
			url: url.map(String::from),
			has_password: false,
			expires_at: None,
			revoked: !active,
			downloads: 0,
			active,
		}
	}

	#[test]
	fn a_name_shares_only_when_one_person_has_it() {
		let people =
			[person("Sam Lee", "sam@one.test"), person("Sam Lee", "sam@two.test"), person("Ada", "ada@x.test")];
		assert_eq!(recipient("ada", &people), Ok("ada@x.test".into()));
		assert_eq!(recipient("sam@two.test", &people), Ok("sam@two.test".into()));
		assert_eq!(
			recipient("Sam Lee", &people),
			Err("More than one person is called Sam Lee. Type the address.".into())
		);
		assert_eq!(recipient("Bo", &people), Err("No one called Bo has Drive here. Type the address.".into()));
	}

	#[test]
	fn every_share_shows_its_address() {
		let share = |name: &str| Share {
			id: "s".into(),
			user_id: "u".into(),
			name: name.into(),
			email: "sam@one.test".into(),
			role: "view".into(),
		};
		assert_eq!(share_label(&share("Sam Lee")), "Sam Lee (sam@one.test)");
		assert_eq!(share_label(&share("")), "sam@one.test");
	}

	#[test]
	fn copy_link_never_makes_a_link_itself() {
		let live = link("l2", Some("https://kite.test/d/abc"), true);
		let links = Links { links: vec![link("l1", None, true), live.clone()], max_days: 7 };
		assert_eq!(copy_plan(&links), CopyPlan::Copy(live));
		// A live link the server cannot say again, or a revoked one, is not copied, and none is made: Create Link asks.
		let unsaid = Links {
			links: vec![link("l1", None, true), link("l3", Some("https://kite.test/d/x"), false)],
			max_days: 7,
		};
		assert_eq!(copy_plan(&unsaid), CopyPlan::Ask);
		assert_eq!(copy_plan(&Links { links: Vec::new(), max_days: 0 }), CopyPlan::Off);
	}
}
