use gpui::{
	Div, ElementId, FontWeight, InteractiveElement as _, ParentElement as _, Role, SharedString, Stateful,
	StatefulInteractiveElement as _, Styled as _, div, px,
};

use crate::Theme;

/// How serious a [`notice`] is: red only for what the web draws red (phishing, a failed domain check, a copied
/// contact name), amber for everything else worth saying.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum NoticeTone {
	Danger,
	Caution,
}

/// A notice (the web's `ReaderNotice`): one thing to say about what is open, a short title and the reasons under it,
/// read as a status with `spoken` as its whole text, so VoiceOver says it once and in full.
pub fn notice(
	theme: &Theme,
	id: impl Into<ElementId>,
	tone: NoticeTone,
	title: impl Into<SharedString>,
	lines: impl IntoIterator<Item = impl Into<SharedString>>,
	spoken: impl Into<SharedString>,
) -> Stateful<Div> {
	let p = &theme.palette;
	let (ink, wash) = match tone {
		NoticeTone::Danger => (p.warn, p.warn_wash),
		NoticeTone::Caution => (p.caution, p.caution_wash),
	};
	div()
		.id(id)
		.role(Role::Status)
		.aria_label(spoken.into())
		.px(px(12.0))
		.py(px(8.0))
		.rounded(px(theme.metrics.r_ctl))
		.bg(wash)
		.border_1()
		.border_color(ink)
		.text_size(px(13.0))
		.text_color(ink)
		.flex()
		.flex_col()
		.gap(px(2.0))
		.child(div().font_weight(FontWeight::SEMIBOLD).child(title.into()))
		.children(lines.into_iter().map(|line| div().text_color(p.ink).child(line.into())))
}
