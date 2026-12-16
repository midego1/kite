//! The glass kit for GPUI: the same parts as the web's `src/components/glass/kit/` (PLAN.md, section 3.2), built
//! from a [`Theme`](crate::Theme). Screens use these and the theme, never raw colours or GPUI styling of their own,
//! so a GPUI API change is absorbed here. Parts take their words as arguments and know nothing about mail.
//!
//! Phase 1 has the frame's parts: the sky, a sheet at a depth, buttons, a tag with its swatch, a key cap and an
//! empty state; the Agenda added the date picker, mail triage the toast and the reader the notice. The list row,
//! search field, segmented control, toolbar, card and placeholder bar follow with the screens that need them.

mod button;
mod date_picker;
mod empty_state;
mod key;
mod notice;
mod sheet;
mod sky;
mod tag;
mod toast;

pub use button::{ButtonKind, glass_button};
pub use date_picker::{OnDate, date_picker};
pub use empty_state::empty_state;
pub use key::key_cap;
pub use notice::{NoticeTone, notice};
pub use sheet::sheet;
pub use sky::sky;
pub use tag::{swatch, tag};
pub use toast::{toast, toast_action};

/// Text without a size of its own is 14px, as in the web's prototype.
pub const TEXT_SIZE: f32 = 14.0;
