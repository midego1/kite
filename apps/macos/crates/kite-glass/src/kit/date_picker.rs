use std::rc::Rc;

use chrono::{Datelike, NaiveDate};
use gpui::{
	App, Div, ElementId, FontWeight, InteractiveElement as _, ParentElement as _, Role, SharedString, Stateful,
	StatefulInteractiveElement as _, Styled as _, Window, div, prelude::FluentBuilder as _, px,
};

use crate::Theme;
use crate::date_picker::{WEEKDAYS, month_page, month_shifted};

/// What a page of the picker does with a day or a month: the caller's.
pub type OnDate = Rc<dyn Fn(NaiveDate, &mut Window, &mut App)>;

/// A month's page of days (the Agenda editor's date picker): ‹ and › for the months around it, six weeks Monday
/// first, today ringed and the chosen day on the kite gradient. A day says its full date to VoiceOver. `on_pick`
/// gets a day, `on_month` the first day of the month to show.
pub fn date_picker(
	theme: &Theme,
	id: &str,
	page: NaiveDate,
	chosen: NaiveDate,
	today: NaiveDate,
	on_pick: OnDate,
	on_month: OnDate,
) -> Stateful<Div> {
	let p = &theme.palette;
	let arrow = |label: &'static str, name: &'static str, by: i32| {
		let on_month = on_month.clone();
		div()
			.id(SharedString::from(format!("{id}-{name}")))
			.role(Role::Button)
			.aria_label(name)
			.px(px(8.))
			.rounded(px(theme.metrics.r_ctl))
			.cursor_pointer()
			.hover(|style| style.bg(p.chip_hover))
			.child(label)
			.on_click(move |_, window, cx| on_month(month_shifted(page, by), window, cx))
	};
	let head = div()
		.flex()
		.items_center()
		.pb(px(4.))
		.child(
			div()
				.flex_1()
				.font_weight(FontWeight::SEMIBOLD)
				.child(SharedString::from(page.format("%B %Y").to_string())),
		)
		.child(arrow("‹", "Previous month", -1))
		.child(arrow("›", "Next month", 1));
	let names = div().flex().children(
		WEEKDAYS.iter().map(|name| div().flex_1().text_center().text_size(px(11.)).text_color(p.ink_2).child(*name)),
	);
	let days = month_page(page);
	let weeks = days.chunks(7).map(|week| {
		div().flex().children(week.iter().map(|day| {
			let day = *day;
			let on_pick = on_pick.clone();
			let (is_chosen, is_today, outside) = (day == chosen, day == today, day.month() != page.month());
			div()
				.id(ElementId::Name(SharedString::from(format!("{id}-{day}"))))
				.role(Role::Button)
				.aria_label(SharedString::from(day.format("%A %-d %B %Y").to_string()))
				.aria_selected(is_chosen)
				.flex_1()
				.h(px(26.))
				.flex()
				.items_center()
				.justify_center()
				.rounded(px(theme.metrics.r_ctl))
				.text_size(px(12.))
				.cursor_pointer()
				.text_color(if outside { p.ink_2 } else { p.ink })
				.when(is_today && !is_chosen, |cell| cell.border_1().border_color(p.kite_a))
				.when(is_chosen, |cell| cell.bg(p.kite_a).text_color(p.on_kite).font_weight(FontWeight::SEMIBOLD))
				.when(!is_chosen, |cell| cell.hover(|style| style.bg(p.chip_hover)))
				.child(SharedString::from(day.day().to_string()))
				.on_click(move |_, window, cx| on_pick(day, window, cx))
		}))
	});
	div()
		.id(SharedString::from(id.to_string()))
		.role(Role::Group)
		.aria_label(SharedString::from(page.format("%B %Y").to_string()))
		.flex()
		.flex_col()
		.gap(px(2.))
		.p(px(8.))
		.rounded(px(theme.metrics.r_ctl))
		.bg(p.chip)
		.border_1()
		.border_color(p.edge)
		.text_size(px(13.))
		.text_color(p.ink)
		.child(head)
		.child(names)
		.children(weeks)
}
