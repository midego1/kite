//! The Agenda's editor (PLAN.md 7.4, A2): a float sheet over the Agenda with the event's title, its start and end
//! (the kit's date picker and times as typed: `9:30`, `930`, `9pm`), all day, how it repeats (Kite's rules, with the
//! days for "On Days"), the zone it repeats in, its place, a description of several lines, its colour, its guests
//! and the mailbox that invites them.
//!
//! Times are the Mac's, as the grid shows them; a series keeps repeating in its own zone (decision 20), which the
//! editor shows and lets you change. The editor only gathers [`Fields`]: the view turns them into a change (and asks
//! about a series' scope), applies it to what it shows and hands it to the sync task.

use std::rc::Rc;

use chrono::{Datelike, NaiveDate, NaiveTime};
use gpui::{
	App, AppContext as _, Context, Div, Entity, EventEmitter, FocusHandle, Focusable, FontWeight, Hsla,
	InteractiveElement as _, IntoElement, ParentElement as _, Render, Role, SharedString, Stateful,
	StatefulInteractiveElement as _, Styled as _, Subscription, Window, div, prelude::FluentBuilder as _, px, relative,
};
use kite_core::calendar::write::{Fields, looks_like_address};
use kite_core::calendar::{self, COLORS, Event, Occurrence, Repeat, Zone, layout, text};
use kite_core::models::MailboxInfo;
use kite_glass::date_picker::{parse_time, time_text};
use kite_glass::kit::{self, ButtonKind};
use kite_glass::tokens::LABEL_COLORS;
use kite_glass::{Depth, Theme};

use crate::shell::theme;
use crate::text_field::{TextField, TextFieldEvent};

/// The key context of the editor (its own keys: none beyond its fields' and Escape, which the Agenda's close takes).
pub const CONTEXT: &str = "CalendarEditor";

/// What is edited.
#[derive(Clone)]
pub enum Target {
	New,
	/// An event, or a series: `at` is the occurrence it was opened from (None for a single event).
	Existing {
		event: Box<Event>,
		at: Option<i64>,
	},
}

/// What the editor asks of the view.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum EditorEvent {
	/// Save was asked for: the view reads [`Editor::fields`].
	Save,
	Cancel,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Side {
	Start,
	End,
}

/// Kite's five rules as the editor names them.
const REPEATS: [(Repeat, &str); 5] = [
	(Repeat::None, "Never"),
	(Repeat::Daily, "Daily"),
	(Repeat::Weekly, "Weekly"),
	(Repeat::Weekdays, "On Days"),
	(Repeat::Monthly, "Monthly"),
];
/// The days of "On Days", Monday first: their short name and the server's number (0 is Sunday).
const DAYS: [(&str, u8); 7] = [("Mo", 1), ("Tu", 2), ("We", 3), ("Th", 4), ("Fr", 5), ("Sa", 6), ("Su", 0)];

pub struct Editor {
	pub target: Target,
	focus: FocusHandle,
	title: Entity<TextField>,
	starts: Entity<TextField>,
	ends: Entity<TextField>,
	zone_field: Entity<TextField>,
	location: Entity<TextField>,
	description: Entity<TextField>,
	guests: Entity<TextField>,
	start_date: NaiveDate,
	end_date: NaiveDate,
	/// The month the picker shows, and which date it sets (None: closed).
	page: NaiveDate,
	picking: Option<Side>,
	all_day: bool,
	repeat: Repeat,
	days: Vec<u8>,
	color: usize,
	mailboxes: Vec<MailboxInfo>,
	/// The mailbox the invitations go from (an index into `mailboxes`), or None: none are sent.
	from: Option<usize>,
	may_invite: bool,
	mac: Zone,
	today: NaiveDate,
	problem: Option<String>,
	_subscriptions: Vec<Subscription>,
}

impl EventEmitter<EditorEvent> for Editor {}

impl Editor {
	/// An editor for `target`, from `starts_at` to `ends_at` (an occurrence's times for a series, the slot's for a
	/// new event), with the title field focused.
	#[allow(clippy::too_many_arguments, reason = "what an editor starts from, said once at its one caller")]
	pub fn new(
		target: Target,
		starts_at: i64,
		ends_at: i64,
		mailboxes: Vec<MailboxInfo>,
		may_invite: bool,
		window: &mut Window,
		cx: &mut Context<Self>,
	) -> Editor {
		let mac = Zone::system();
		let field = |label: &str, placeholder: &str, cx: &mut Context<Self>| {
			let (label, placeholder) = (label.to_string(), placeholder.to_string());
			cx.new(move |cx| TextField::new(&label, &placeholder, cx))
		};
		let title = field("Title", "Title", cx);
		let starts = field("Starts at", "9:00", cx);
		let ends = field("Ends at", "10:00", cx);
		let zone_field = field("Repeats in time zone", "Europe/Amsterdam", cx);
		let location = field("Location", "Location", cx);
		let description = cx.new(|cx| TextField::new("Description", "Description", cx).multiline(4));
		let guests = field("Guests", "Addresses, separated by commas", cx);
		let mut subscriptions = Vec::new();
		for each in [&title, &starts, &ends, &zone_field, &location, &description, &guests] {
			subscriptions.push(cx.subscribe_in(
				each,
				window,
				|editor: &mut Editor, _, event: &TextFieldEvent, _, cx| editor.on_field(*event, cx),
			));
		}
		let whole = layout::is_all_day(&Occurrence { event: 0, starts_at, ends_at }, mac);
		let start_date = layout::date_of(mac, starts_at);
		let end_date = layout::date_of(mac, if whole { ends_at - 1 } else { ends_at }).max(start_date);
		let mut editor = Editor {
			target: target.clone(),
			focus: cx.focus_handle(),
			title,
			starts,
			ends,
			zone_field,
			location,
			description,
			guests,
			start_date,
			end_date,
			page: start_date,
			picking: None,
			all_day: whole,
			repeat: Repeat::None,
			days: Vec::new(),
			color: 0,
			from: (may_invite && !mailboxes.is_empty()).then_some(0),
			mailboxes,
			may_invite,
			mac,
			today: layout::date_of(mac, starts_at.max(0)),
			problem: None,
			_subscriptions: subscriptions,
		};
		let set = |entity: &Entity<TextField>, value: &str, cx: &mut Context<Self>| {
			let value = value.to_string();
			entity.update(cx, |field, cx| field.set_text(&value, cx));
		};
		set(&editor.starts, &time_text(layout::wall_time(mac, starts_at).time()), cx);
		set(&editor.ends, &time_text(layout::wall_time(mac, ends_at).time()), cx);
		match &target {
			Target::New => set(&editor.zone_field, &mac.name(), cx),
			Target::Existing { event, .. } => {
				set(&editor.title, &event.title, cx);
				set(&editor.location, &event.location, cx);
				set(&editor.description, &event.description, cx);
				set(&editor.guests, &event.attendees.join(", "), cx);
				set(&editor.zone_field, &event.zone().name(), cx);
				editor.repeat = event.repeat;
				editor.days = event.repeat_days.clone();
				editor.color = event.color_index() % COLORS.len();
				// Changing an event sends nothing unless asked to.
				editor.from = None;
			}
		}
		editor.today = layout::date_of(mac, crate::calendar_view::now_ms());
		let focus = editor.title.read(cx).focus_handle(cx);
		window.focus(&focus, cx);
		editor
	}

	fn on_field(&mut self, event: TextFieldEvent, cx: &mut Context<Self>) {
		match event {
			TextFieldEvent::Submit => cx.emit(EditorEvent::Save),
			TextFieldEvent::Cancel => cx.emit(EditorEvent::Cancel),
			TextFieldEvent::Changed => {
				if self.problem.take().is_some() {
					cx.notify();
				}
			}
			TextFieldEvent::Up | TextFieldEvent::Down => {}
		}
	}

	/// The mailboxes invitations may go from (indexes into `mailboxes`): any for a new event; for one that exists,
	/// only its own, which the server sends from and an edit cannot change. None: it has none here.
	fn senders(&self) -> Vec<usize> {
		senders(self.existing(), &self.mailboxes)
	}

	/// For an event that exists, its mailbox (None inside: it has none); None for a new one.
	fn existing(&self) -> Option<Option<&str>> {
		match &self.target {
			Target::New => None,
			Target::Existing { event, .. } => Some(event.mailbox_id.as_deref()),
		}
	}

	/// Fills in the title (what the quick field held), its caret at the end.
	pub fn set_title(&mut self, title: &str, cx: &mut Context<Self>) {
		self.title.update(cx, |field, cx| field.set_text(title, cx));
	}

	/// What was typed and chosen as the fields of a change, or None with the problem said under the fields.
	pub fn fields(&mut self, cx: &mut Context<Self>) -> Option<Fields> {
		match self.gather(cx) {
			Ok(fields) => Some(fields),
			Err(problem) => {
				self.problem = Some(problem);
				cx.notify();
				None
			}
		}
	}

	fn gather(&self, cx: &App) -> Result<Fields, String> {
		let text_of = |entity: &Entity<TextField>| entity.read(cx).text().trim().to_string();
		let title = text_of(&self.title);
		if title.is_empty() {
			return Err("Give the event a title.".into());
		}
		let at = |date: NaiveDate, time: NaiveTime| self.mac.instant_ms(calendar::zone::wall(date.and_time(time)));
		let (starts_at, ends_at) = if self.all_day {
			(at(self.start_date, NaiveTime::MIN), at(self.end_date + chrono::Duration::days(1), NaiveTime::MIN))
		} else {
			let start = parse_time(&text_of(&self.starts)).ok_or("Type a start time such as 9:30 or 2pm.")?;
			let end = parse_time(&text_of(&self.ends)).ok_or("Type an end time such as 10:30 or 3pm.")?;
			(at(self.start_date, start), at(self.end_date, end))
		};
		if ends_at <= starts_at {
			return Err("The event must end after it starts.".into());
		}
		let zone = text_of(&self.zone_field);
		let time_zone = if zone.is_empty() {
			None
		} else {
			let parsed = Zone::parse(Some(&zone));
			let named_utc = zone.eq_ignore_ascii_case("utc") || zone.eq_ignore_ascii_case("etc/utc");
			if parsed == Zone::UTC && !named_utc && !zone.starts_with(['+', '-']) {
				return Err(format!("Kite does not know the time zone “{zone}”: try a name such as Europe/Amsterdam."));
			}
			Some(parsed.name())
		};
		let guests: Vec<String> = text_of(&self.guests)
			.split([',', ';', '\n', ' '])
			.map(str::trim)
			.filter(|guest| !guest.is_empty())
			.map(str::to_string)
			.collect();
		if let Some(wrong) = guests.iter().find(|guest| !looks_like_address(guest)) {
			return Err(format!("“{wrong}” is not an email address."));
		}
		let mut days = self.days.clone();
		if self.repeat == Repeat::Weekdays && days.is_empty() {
			days.push(self.start_date.weekday().num_days_from_sunday() as u8);
		}
		let inviting = self.from.filter(|_| self.may_invite && !guests.is_empty());
		let (mailbox_id, inviting) = mailbox_of(self.existing(), &self.mailboxes, inviting);
		Ok(Fields {
			title,
			description: self.description.read(cx).text().trim().to_string(),
			location: text_of(&self.location),
			attendees: guests,
			color: COLORS[self.color % COLORS.len()].to_string(),
			repeat: self.repeat.as_str().into(),
			repeat_days: if self.repeat == Repeat::Weekdays { days } else { Vec::new() },
			time_zone,
			starts_at,
			ends_at,
			mailbox_id,
			from: inviting,
		})
	}

	fn pick(&mut self, date: NaiveDate, cx: &mut Context<Self>) {
		match self.picking {
			Some(Side::Start) => {
				// The end keeps its distance from the start.
				let length = self.end_date - self.start_date;
				self.start_date = date;
				self.end_date = date + length;
			}
			Some(Side::End) => self.end_date = date.max(self.start_date),
			None => {}
		}
		self.picking = None;
		self.problem = None;
		cx.notify();
	}

	fn toggle_picker(&mut self, side: Side, cx: &mut Context<Self>) {
		self.picking = if self.picking == Some(side) { None } else { Some(side) };
		self.page = if side == Side::Start { self.start_date } else { self.end_date };
		cx.notify();
	}

	fn toggle_day(&mut self, day: u8, cx: &mut Context<Self>) {
		match self.days.iter().position(|chosen| *chosen == day) {
			Some(index) => {
				self.days.remove(index);
			}
			None => {
				self.days.push(day);
				self.days.sort_unstable();
			}
		}
		cx.notify();
	}

	fn has_guests(&self, cx: &App) -> bool {
		!self.guests.read(cx).text().trim().is_empty()
	}
}

/// A segment of a choice of a few (the Agenda's views use the same look).
fn segment(theme: &Theme, id: impl Into<SharedString>, label: impl Into<SharedString>, on: bool) -> Stateful<Div> {
	let p = &theme.palette;
	let label: SharedString = label.into();
	div()
		.id(id.into())
		.role(Role::Button)
		.aria_label(label.clone())
		.aria_selected(on)
		.px(px(10.))
		.h(px(theme.metrics.control - 6.))
		.flex()
		.items_center()
		.rounded(px(theme.metrics.r_seg - 2.))
		.text_size(px(12.))
		.cursor_pointer()
		.text_color(if on { p.ink } else { p.ink_2 })
		.when(on, |segment| segment.bg(p.segment_on).font_weight(FontWeight::MEDIUM))
		.child(label)
}

fn track(theme: &Theme, id: &'static str, label: &'static str) -> Stateful<Div> {
	div()
		.id(id)
		.role(Role::Group)
		.aria_label(label)
		.flex()
		.flex_wrap()
		.p(px(2.))
		.gap(px(2.))
		.rounded(px(theme.metrics.r_seg))
		.bg(theme.palette.segment_track)
}

/// One row of the editor: a label on the start side, what it sets beside it.
fn row(theme: &Theme, label: &'static str, content: impl IntoElement) -> Div {
	div()
		.flex()
		.items_start()
		.gap(px(10.))
		.child(div().w(px(84.)).pt(px(6.)).flex_none().text_size(px(12.)).text_color(theme.palette.ink_2).child(label))
		.child(div().flex_1().min_w_0().child(content))
}

impl Render for Editor {
	fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
		let theme = theme(window, cx);
		let p = &theme.palette;
		let heading = match self.target {
			Target::New => "New Event",
			Target::Existing { .. } => "Edit Event",
		};
		let date_button = |side: Side, date: NaiveDate, cx: &mut Context<Self>| {
			let id = if side == Side::Start { "calendar-editor-start-date" } else { "calendar-editor-end-date" };
			kit::glass_button(&theme, id, text::short_date(date), ButtonKind::Plain)
				.aria_label(SharedString::from(format!(
					"{} {}",
					if side == Side::Start { "Starts" } else { "Ends" },
					text::long_date(date)
				)))
				.on_click(cx.listener(move |editor, _, _, cx| editor.toggle_picker(side, cx)))
		};
		let when = div()
			.flex()
			.flex_col()
			.gap(px(6.))
			.child(
				div()
					.flex()
					.items_center()
					.gap(px(6.))
					.child(date_button(Side::Start, self.start_date, cx))
					.when(!self.all_day, |line| line.child(div().w(px(84.)).child(self.starts.clone())))
					.child(div().text_color(p.ink_2).child("to"))
					.child(date_button(Side::End, self.end_date, cx))
					.when(!self.all_day, |line| line.child(div().w(px(84.)).child(self.ends.clone()))),
			)
			.when_some(self.picking, |when, _| {
				let this = cx.entity().downgrade();
				let pick_this = this.clone();
				let on_pick: kit::OnDate = Rc::new(move |date, _, cx| {
					pick_this.update(cx, |editor, cx| editor.pick(date, cx)).ok();
				});
				let on_month: kit::OnDate = Rc::new(move |month, _, cx| {
					this.update(cx, |editor: &mut Editor, cx| {
						editor.page = month;
						cx.notify();
					})
					.ok();
				});
				let chosen = if self.picking == Some(Side::Start) { self.start_date } else { self.end_date };
				when.child(div().id("calendar-editor-picker").w(px(260.)).child(kit::date_picker(
					&theme,
					"calendar-editor-day",
					self.page,
					chosen,
					self.today,
					on_pick,
					on_month,
				)))
			})
			.child(
				div()
					.id("calendar-editor-all-day")
					.role(Role::CheckBox)
					.aria_label("All day")
					.aria_toggled(if self.all_day { gpui::Toggled::True } else { gpui::Toggled::False })
					.flex()
					.items_center()
					.gap(px(6.))
					.cursor_pointer()
					.text_size(px(13.))
					.child(
						div()
							.size(px(16.))
							.rounded(px(4.))
							.border_1()
							.border_color(if self.all_day { p.kite_a } else { p.edge })
							.when(self.all_day, |check| check.bg(p.kite_a))
							.flex()
							.items_center()
							.justify_center()
							.text_size(px(11.))
							.text_color(p.on_kite)
							.when(self.all_day, |check| check.child("✓")),
					)
					.child("All day")
					.on_click(cx.listener(|editor, _, _, cx| {
						editor.all_day = !editor.all_day;
						cx.notify();
					})),
			);
		let repeat = div()
			.flex()
			.flex_col()
			.gap(px(6.))
			.child(track(&theme, "calendar-editor-repeat", "Repeat").children(REPEATS.into_iter().map(
				|(rule, name)| {
					segment(&theme, format!("calendar-editor-repeat-{}", rule.as_str()), name, self.repeat == rule)
						.on_click(cx.listener(move |editor, _, _, cx| {
							editor.repeat = rule;
							cx.notify();
						}))
				},
			)))
			.when(self.repeat == Repeat::Weekdays, |repeat| {
				repeat.child(track(&theme, "calendar-editor-days", "Days").children(DAYS.into_iter().map(
					|(name, day)| {
						segment(&theme, format!("calendar-editor-day-{day}"), name, self.days.contains(&day))
							.on_click(cx.listener(move |editor, _, _, cx| editor.toggle_day(day, cx)))
					},
				)))
			});
		let colors =
			div().id("calendar-editor-colors").role(Role::Group).aria_label("Colour").flex().gap(px(8.)).children(
				LABEL_COLORS.iter().enumerate().map(|(index, (name, color))| {
					let on = index == self.color;
					div()
						.id(("calendar-editor-color", index))
						.role(Role::Button)
						.aria_label(*name)
						.aria_selected(on)
						.size(px(20.))
						.rounded(px(10.))
						.cursor_pointer()
						.bg(theme.swatch(*color))
						.border_2()
						.border_color(if on { Hsla::from(p.ink) } else { gpui::transparent_black() })
						.on_click(cx.listener(move |editor, _, _, cx| {
							editor.color = index;
							cx.notify();
						}))
				}),
			);
		let guests_named = self.has_guests(cx);
		let senders = self.senders();
		let note = |text: &'static str| div().text_size(px(12.)).text_color(p.ink_2).child(text).into_any_element();
		let invite: Option<gpui::AnyElement> = if !guests_named {
			None
		} else if !self.may_invite {
			Some(note("This sign-in may not send mail, so the event is saved without invitations."))
		} else if senders.is_empty() && matches!(self.target, Target::Existing { .. }) {
			Some(note("This event has no mailbox here to send invitations from, so it is saved without them."))
		} else if senders.is_empty() {
			None
		} else {
			Some(
				track(&theme, "calendar-editor-from", "Send invitations from")
					.child(segment(&theme, "calendar-editor-from-none", "Don’t Send", self.from.is_none()).on_click(
						cx.listener(|editor, _, _, cx| {
							editor.from = None;
							cx.notify();
						}),
					))
					.children(senders.iter().map(|&index| {
						let mailbox = &self.mailboxes[index];
						segment(
							&theme,
							format!("calendar-editor-from-{index}"),
							mailbox.address.clone(),
							self.from == Some(index),
						)
						.on_click(cx.listener(move |editor, _, _, cx| {
							editor.from = Some(index);
							cx.notify();
						}))
					}))
					.into_any_element(),
			)
		};
		let body = div()
			.id("calendar-editor-body")
			.flex_1()
			.min_h_0()
			.overflow_y_scroll()
			.px(px(18.))
			.flex()
			.flex_col()
			.gap(px(10.))
			.child(div().id("calendar-editor-title").child(self.title.clone()))
			.child(row(&theme, "When", when))
			.child(row(&theme, "Repeat", repeat))
			.when(self.repeat != Repeat::None, |body| {
				body.child(row(&theme, "Time zone", div().id("calendar-editor-zone").child(self.zone_field.clone())))
			})
			.child(row(&theme, "Location", self.location.clone()))
			.child(row(&theme, "Description", self.description.clone()))
			.child(row(&theme, "Colour", colors))
			.child(row(&theme, "Guests", self.guests.clone()))
			.when_some(invite, |body, invite| body.child(row(&theme, "Invitations", invite)))
			.when_some(self.problem.clone(), |body, problem| {
				body.child(
					div()
						.id("calendar-editor-problem")
						.role(Role::Alert)
						.aria_label(SharedString::from(problem.clone()))
						.text_size(px(12.))
						.text_color(p.warn)
						.child(SharedString::from(problem)),
				)
			});
		let footer = div()
			.px(px(18.))
			.py(px(12.))
			.flex()
			.justify_end()
			.gap(px(8.))
			.child(
				kit::glass_button(&theme, "calendar-editor-cancel", "Cancel", ButtonKind::Plain)
					.on_click(cx.listener(|_, _, _, cx| cx.emit(EditorEvent::Cancel))),
			)
			.child(
				kit::glass_button(&theme, "calendar-editor-save", "Save", ButtonKind::Primary)
					.on_click(cx.listener(|_, _, _, cx| cx.emit(EditorEvent::Save))),
			);
		kit::sheet(&theme, Depth::Float)
			.id("calendar-editor")
			.role(Role::Dialog)
			.aria_label(heading)
			.key_context(CONTEXT)
			.track_focus(&self.focus)
			.w(px(520.))
			.max_h(relative(0.92))
			.flex()
			.flex_col()
			.text_color(p.ink)
			.text_size(px(13.))
			.child(
				div()
					.px(px(18.))
					.pt(px(16.))
					.pb(px(10.))
					.text_size(px(17.))
					.font_weight(FontWeight::BOLD)
					.child(heading),
			)
			.child(body)
			.child(footer)
	}
}

impl Focusable for Editor {
	fn focus_handle(&self, _: &App) -> FocusHandle {
		self.focus.clone()
	}
}

/// The mailboxes invitations may go from (indexes into `mailboxes`): any for a new event (`existing` None); for one
/// that exists, only its own, which the server sends from and an edit cannot change (none: it has none here).
fn senders(existing: Option<Option<&str>>, mailboxes: &[MailboxInfo]) -> Vec<usize> {
	match existing {
		None => (0..mailboxes.len()).collect(),
		Some(own) => mailboxes.iter().position(|mailbox| own == Some(mailbox.id.as_str())).into_iter().collect(),
	}
}

/// The event's mailbox and the address invitations go from, with `chosen` the sender picked (an index into
/// `mailboxes`, None: none are sent). A new event always gets a mailbox, the one inviting else the first, as on the
/// web: an edit cannot set one, and invitations to guests added later are sent from it.
fn mailbox_of(
	existing: Option<Option<&str>>,
	mailboxes: &[MailboxInfo],
	chosen: Option<usize>,
) -> (Option<String>, Option<String>) {
	let inviting = chosen.filter(|index| senders(existing, mailboxes).contains(index)).map(|index| &mailboxes[index]);
	let mailbox = match existing {
		Some(own) => own.map(str::to_string),
		None => inviting.or(mailboxes.first()).map(|mailbox| mailbox.id.clone()),
	};
	(mailbox, inviting.map(|mailbox| mailbox.address.clone()))
}

#[cfg(test)]
mod tests {
	use super::*;

	fn mailboxes() -> Vec<MailboxInfo> {
		["m1", "m2"]
			.iter()
			.enumerate()
			.map(|(key, id)| MailboxInfo {
				key: key as i64,
				id: id.to_string(),
				address: format!("{id}@kite.example"),
				name: id.to_string(),
				color: 0,
			})
			.collect()
	}

	/// Review of #617, finding 4: a new event always has a mailbox; one that exists offers only its own, and none
	/// when it has none.
	#[test]
	fn invitations_go_from_the_events_own_mailbox() {
		let all = mailboxes();
		assert_eq!(senders(None, &all), [0, 1]);
		assert_eq!(mailbox_of(None, &all, None), (Some("m1".into()), None), "the first, without inviting");
		assert_eq!(mailbox_of(None, &all, Some(1)), (Some("m2".into()), Some("m2@kite.example".into())));
		assert_eq!(mailbox_of(None, &[], None), (None, None));

		assert_eq!(senders(Some(Some("m2")), &all), [1]);
		assert_eq!(mailbox_of(Some(Some("m2")), &all, Some(1)), (Some("m2".into()), Some("m2@kite.example".into())));
		assert_eq!(mailbox_of(Some(Some("m2")), &all, Some(0)), (Some("m2".into()), None), "not another mailbox");
		assert!(senders(Some(None), &all).is_empty(), "no mailbox: nothing to send from");
		assert_eq!(mailbox_of(Some(None), &all, Some(0)), (None, None));
		assert!(senders(Some(Some("elsewhere")), &all).is_empty());
	}
}
