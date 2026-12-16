//! `KiteTextField`, the one-line text field (PLAN.md section 3.1) of sign-in, search and the command palette:
//! typing with the system's input methods (marked text for accents and Asian scripts), the caret and selection by
//! key and mouse, word movement (⌥← ⌥→) and deleting by word (⌥⌫) or to the start (⌘⌫), cut, copy and paste, undo
//! and redo (⌘Z ⇧⌘Z, typing grouped), a clear button, and text longer than the field scrolling with the caret.
//! Ported from GPUI's `examples/input.rs` at the pinned revision and drawn in the glass design.
//!
//! [`TextField::multiline`] makes it a field of several lines (an event's description): Return starts a new line,
//! ⌘↩ submits, the arrows up and down move between the lines (wrapped as drawn), and pasted lines stay lines.
//!
//! Its keys apply in its own key context, below whatever view holds it, so they win over the view's: Escape, Return
//! and the arrows are the field's while it has the focus. The app's bare keys (`j`, `g i`, `/`) are switched off
//! inside it by the command registry (`commands::install`), so they type.

use std::ops::Range;

use std::time::{Duration, Instant};

use gpui::{
	App, Bounds, ClipboardItem, ContentMask, Context, CursorStyle, Element, ElementId, ElementInputHandler, Entity,
	EntityInputHandler, EventEmitter, FocusHandle, Focusable, GlobalElementId, InteractiveElement as _, IntoElement,
	KeyBinding, LayoutId, MouseButton, MouseDownEvent, MouseMoveEvent, MouseUpEvent, PaintQuad, ParentElement as _,
	Pixels, Point, Render, Role, ShapedLine, SharedString, StatefulInteractiveElement as _, Style, Styled as _,
	TextRun, UTF16Selection, UnderlineStyle, Window, WrappedLine, actions, div, fill, point,
	prelude::FluentBuilder as _, px, relative, size,
};
use unicode_segmentation::UnicodeSegmentation as _;

use crate::shell::theme;

actions!(
	text_field,
	[
		Backspace,
		Delete,
		DeleteWordLeft,
		DeleteWordRight,
		DeleteToStart,
		Left,
		Right,
		WordLeft,
		WordRight,
		SelectLeft,
		SelectRight,
		SelectWordLeft,
		SelectWordRight,
		SelectToStart,
		SelectToEnd,
		SelectAll,
		Home,
		End,
		Paste,
		Cut,
		Copy,
		Undo,
		Redo,
		Submit,
		Cancel,
		Up,
		Down,
		Commit,
	]
);

/// The key context of a focused field: its bindings apply only there, so a field never runs the app's bare keys.
pub const CONTEXT: &str = "TextField";

/// Binds the field's keys. Call once at start.
pub fn bind_keys(cx: &mut App) {
	let context = Some(CONTEXT);
	cx.bind_keys([
		KeyBinding::new("backspace", Backspace, context),
		KeyBinding::new("delete", Delete, context),
		KeyBinding::new("alt-backspace", DeleteWordLeft, context),
		KeyBinding::new("alt-delete", DeleteWordRight, context),
		KeyBinding::new("cmd-backspace", DeleteToStart, context),
		KeyBinding::new("left", Left, context),
		KeyBinding::new("right", Right, context),
		KeyBinding::new("alt-left", WordLeft, context),
		KeyBinding::new("alt-right", WordRight, context),
		KeyBinding::new("shift-left", SelectLeft, context),
		KeyBinding::new("shift-right", SelectRight, context),
		KeyBinding::new("alt-shift-left", SelectWordLeft, context),
		KeyBinding::new("alt-shift-right", SelectWordRight, context),
		KeyBinding::new("cmd-shift-left", SelectToStart, context),
		KeyBinding::new("shift-home", SelectToStart, context),
		KeyBinding::new("cmd-shift-right", SelectToEnd, context),
		KeyBinding::new("shift-end", SelectToEnd, context),
		KeyBinding::new("cmd-a", SelectAll, context),
		KeyBinding::new("cmd-v", Paste, context),
		KeyBinding::new("cmd-c", Copy, context),
		KeyBinding::new("cmd-x", Cut, context),
		KeyBinding::new("cmd-z", Undo, context),
		KeyBinding::new("cmd-shift-z", Redo, context),
		KeyBinding::new("home", Home, context),
		KeyBinding::new("cmd-left", Home, context),
		KeyBinding::new("end", End, context),
		KeyBinding::new("cmd-right", End, context),
		KeyBinding::new("enter", Submit, context),
		KeyBinding::new("cmd-enter", Commit, context),
		KeyBinding::new("escape", Cancel, context),
		KeyBinding::new("up", Up, context),
		KeyBinding::new("down", Down, context),
	]);
}

/// What a field tells its owner.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum TextFieldEvent {
	/// The text changed (typing, pasting, undo, the clear button; not [`TextField::set_text`]).
	Changed,
	/// Return was pressed.
	Submit,
	/// Escape was pressed.
	Cancel,
	/// The up or down arrow was pressed (a list under the field moves its selection).
	Up,
	Down,
}

/// The text and selection before an edit, for undo.
#[derive(Clone)]
struct Snapshot {
	content: SharedString,
	selected_range: Range<usize>,
	/// Which end of the selection moves with ⇧ and an arrow (as it was, so undo gives the same selection back).
	selection_reversed: bool,
}

/// What an edit was, so typing in a row is undone as one.
#[derive(Clone, Copy, PartialEq, Eq)]
enum EditKind {
	Typing,
	Deleting,
	Other,
}

/// How many edits undo keeps.
const HISTORY: usize = 100;
/// Typing with pauses shorter than this is one edit to undo.
const TYPING_GROUP: Duration = Duration::from_secs(1);

pub struct TextField {
	focus: FocusHandle,
	content: SharedString,
	placeholder: SharedString,
	/// The field's name for VoiceOver.
	label: SharedString,
	selected_range: Range<usize>,
	selection_reversed: bool,
	marked_range: Option<Range<usize>>,
	last_layout: Option<ShapedLine>,
	last_bounds: Option<Bounds<Pixels>>,
	is_selecting: bool,
	/// How far the text is scrolled to the left, so the caret stays in view.
	scroll_x: Pixels,
	/// Shows a clear button while there is text.
	clearable: bool,
	undo: Vec<Snapshot>,
	redo: Vec<Snapshot>,
	/// The last edit, to group typing for undo.
	last_edit: Option<(EditKind, Instant)>,
	/// Lines shown by a field of several lines; 0 for one line.
	rows: usize,
	/// A field of several lines as last drawn: each line of the text, wrapped, with where it starts.
	last_rows: Vec<Row>,
	/// How far a field of several lines is scrolled up, so the caret stays in view.
	scroll_y: Pixels,
	line_height: Pixels,
}

/// One line of a field of several lines (up to a newline), wrapped to the field's width.
struct Row {
	/// Its first byte in the text.
	start: usize,
	/// Its top, from the text's top.
	top: Pixels,
	line: WrappedLine,
}

impl EventEmitter<TextFieldEvent> for TextField {}

impl TextField {
	pub fn new(label: &str, placeholder: &str, cx: &mut Context<Self>) -> TextField {
		TextField {
			focus: cx.focus_handle(),
			content: SharedString::default(),
			placeholder: SharedString::from(placeholder.to_string()),
			label: SharedString::from(label.to_string()),
			selected_range: 0..0,
			selection_reversed: false,
			marked_range: None,
			last_layout: None,
			last_bounds: None,
			is_selecting: false,
			scroll_x: px(0.),
			clearable: false,
			undo: Vec::new(),
			redo: Vec::new(),
			last_edit: None,
			rows: 0,
			last_rows: Vec::new(),
			scroll_y: px(0.),
			line_height: px(20.),
		}
	}

	/// A field of several lines, showing `rows` of them.
	pub fn multiline(mut self, rows: usize) -> TextField {
		self.rows = rows.max(2);
		self
	}

	/// Where `offset` is drawn in a field of several lines, from the text's top start.
	fn caret_point(&self, offset: usize) -> Option<Point<Pixels>> {
		point_in(&self.last_rows, offset, self.line_height)
	}

	/// The offset nearest to a point of a field of several lines, from the text's top start.
	fn offset_for_point(&self, at: Point<Pixels>) -> usize {
		self.clamp_offset(offset_in(&self.last_rows, at, self.line_height))
	}

	/// ↑ and ↓ in a field of several lines: the caret a line up or down, as drawn.
	fn move_line(&mut self, down: bool, window: &mut Window, cx: &mut Context<Self>) {
		let Some(caret) = self.caret_point(self.cursor_offset()) else { return };
		let y = if down { caret.y + self.line_height * 1.5 } else { caret.y - self.line_height * 0.5 };
		let offset = if y < px(0.) {
			0
		} else if self.last_rows.last().is_some_and(|row| y >= row.top + row.line.size(self.line_height).height) {
			self.content.len()
		} else {
			self.offset_for_point(point(caret.x, y))
		};
		self.move_to(offset, window, cx);
	}

	/// With a clear button while there is text (search).
	pub fn clearable(mut self) -> TextField {
		self.clearable = true;
		self
	}

	pub fn text(&self) -> &str {
		&self.content
	}

	/// Whether an input method is composing (marked text, such as romaji on its way to kana): the text is not what
	/// the person means yet, so an owner that acts on each change (search) waits for the [`TextFieldEvent::Changed`]
	/// that ends it.
	pub fn composing(&self) -> bool {
		self.marked_range.is_some()
	}

	/// Replaces the text (the caret at its end) without a [`TextFieldEvent::Changed`]: the owner knows. Undo can
	/// bring the old text back.
	pub fn set_text(&mut self, text: &str, cx: &mut Context<Self>) {
		if *self.content == *text {
			return;
		}
		self.remember(EditKind::Other);
		self.content = SharedString::from(text.to_string());
		self.selected_range = text.len()..text.len();
		self.selection_reversed = false;
		self.marked_range = None;
		cx.notify();
	}

	/// Selects `range` of the text (byte offsets, kept to the text and to character boundaries): a rename selects the
	/// name without its extension, as Finder does.
	pub fn select(&mut self, range: Range<usize>, cx: &mut Context<Self>) {
		self.selected_range = self.clamp_range(range);
		self.selection_reversed = false;
		cx.notify();
	}

	/// Keeps the text before an edit for undo. Typing (or deleting) in a row within [`TYPING_GROUP`] is one edit.
	fn remember(&mut self, kind: EditKind) {
		let now = Instant::now();
		let grouped = kind != EditKind::Other
			&& self.last_edit.is_some_and(|(last, at)| last == kind && now.duration_since(at) < TYPING_GROUP);
		self.last_edit = Some((kind, now));
		self.redo.clear();
		if grouped {
			return;
		}
		self.undo.push(self.snapshot());
		if self.undo.len() > HISTORY {
			self.undo.remove(0);
		}
	}

	fn snapshot(&self) -> Snapshot {
		Snapshot {
			content: self.content.clone(),
			selected_range: self.selected_range.clone(),
			selection_reversed: self.selection_reversed,
		}
	}

	fn restore(&mut self, snapshot: Snapshot, window: &mut Window, cx: &mut Context<Self>) {
		self.content = snapshot.content;
		self.selected_range = self.clamp_range(snapshot.selected_range);
		self.selection_reversed = snapshot.selection_reversed && !self.selected_range.is_empty();
		self.marked_range = None;
		self.last_edit = None;
		window.notify_text_input_changed(&self.focus);
		cx.emit(TextFieldEvent::Changed);
		cx.notify();
	}

	fn undo(&mut self, _: &Undo, window: &mut Window, cx: &mut Context<Self>) {
		let Some(snapshot) = self.undo.pop() else {
			window.play_system_bell();
			return;
		};
		self.redo.push(self.snapshot());
		self.restore(snapshot, window, cx);
	}

	fn redo(&mut self, _: &Redo, window: &mut Window, cx: &mut Context<Self>) {
		let Some(snapshot) = self.redo.pop() else {
			window.play_system_bell();
			return;
		};
		self.undo.push(self.snapshot());
		self.restore(snapshot, window, cx);
	}

	/// The clear button: the text goes (undo brings it back) and the field keeps the focus.
	fn clear(&mut self, window: &mut Window, cx: &mut Context<Self>) {
		if self.content.is_empty() {
			return;
		}
		self.remember(EditKind::Other);
		self.content = SharedString::default();
		self.selected_range = 0..0;
		self.selection_reversed = false;
		self.marked_range = None;
		window.focus(&self.focus, cx);
		window.notify_text_input_changed(&self.focus);
		cx.emit(TextFieldEvent::Changed);
		cx.notify();
	}

	fn word_left(&mut self, _: &WordLeft, window: &mut Window, cx: &mut Context<Self>) {
		self.move_to(self.previous_word_start(self.cursor_offset()), window, cx);
	}

	fn word_right(&mut self, _: &WordRight, window: &mut Window, cx: &mut Context<Self>) {
		self.move_to(self.next_word_end(self.cursor_offset()), window, cx);
	}

	fn select_word_left(&mut self, _: &SelectWordLeft, window: &mut Window, cx: &mut Context<Self>) {
		self.select_to(self.previous_word_start(self.cursor_offset()), window, cx);
	}

	fn select_word_right(&mut self, _: &SelectWordRight, window: &mut Window, cx: &mut Context<Self>) {
		self.select_to(self.next_word_end(self.cursor_offset()), window, cx);
	}

	fn select_to_start(&mut self, _: &SelectToStart, window: &mut Window, cx: &mut Context<Self>) {
		self.select_to(0, window, cx);
	}

	fn select_to_end(&mut self, _: &SelectToEnd, window: &mut Window, cx: &mut Context<Self>) {
		self.select_to(self.content.len(), window, cx);
	}

	fn delete_word_left(&mut self, _: &DeleteWordLeft, window: &mut Window, cx: &mut Context<Self>) {
		if self.selected_range.is_empty() {
			self.select_to(self.previous_word_start(self.cursor_offset()), window, cx);
		}
		self.delete_selection(window, cx);
	}

	fn delete_word_right(&mut self, _: &DeleteWordRight, window: &mut Window, cx: &mut Context<Self>) {
		if self.selected_range.is_empty() {
			self.select_to(self.next_word_end(self.cursor_offset()), window, cx);
		}
		self.delete_selection(window, cx);
	}

	fn delete_to_start(&mut self, _: &DeleteToStart, window: &mut Window, cx: &mut Context<Self>) {
		if self.selected_range.is_empty() {
			self.select_to(0, window, cx);
		}
		self.delete_selection(window, cx);
	}

	fn delete_selection(&mut self, window: &mut Window, cx: &mut Context<Self>) {
		if self.selected_range.is_empty() {
			window.play_system_bell();
			return;
		}
		self.edit(EditKind::Deleting, None, "", window, cx);
	}

	fn cancel(&mut self, _: &Cancel, _: &mut Window, cx: &mut Context<Self>) {
		cx.emit(TextFieldEvent::Cancel);
	}

	fn up(&mut self, _: &Up, window: &mut Window, cx: &mut Context<Self>) {
		if self.rows > 0 {
			return self.move_line(false, window, cx);
		}
		cx.emit(TextFieldEvent::Up);
	}

	fn down(&mut self, _: &Down, window: &mut Window, cx: &mut Context<Self>) {
		if self.rows > 0 {
			return self.move_line(true, window, cx);
		}
		cx.emit(TextFieldEvent::Down);
	}

	/// Where the word before `offset` starts (⌥←).
	fn previous_word_start(&self, offset: usize) -> usize {
		let mut start = 0;
		for (index, word) in self.content.split_word_bound_indices() {
			if index >= offset {
				break;
			}
			if word.chars().any(char::is_alphanumeric) {
				start = index;
			}
		}
		start
	}

	/// Where the word after `offset` ends (⌥→).
	fn next_word_end(&self, offset: usize) -> usize {
		self.content
			.split_word_bound_indices()
			.map(|(index, word)| (index + word.len(), word))
			.find(|(end, word)| *end > offset && word.chars().any(char::is_alphanumeric))
			.map_or(self.content.len(), |(end, _)| end)
	}

	/// Replaces `range_utf16` (else the marked text, else the selection) with `new_text`: the one way the text
	/// changes by input, remembered for undo and told to the owner.
	fn edit(
		&mut self,
		kind: EditKind,
		range_utf16: Option<Range<usize>>,
		new_text: &str,
		window: &mut Window,
		cx: &mut Context<Self>,
	) {
		let range = range_utf16
			.as_ref()
			.map(|range_utf16| self.range_from_utf16(range_utf16))
			.or(self.marked_range.clone())
			.unwrap_or(self.selected_range.clone());
		let range = self.clamp_range(range);
		if range.is_empty() && new_text.is_empty() {
			return;
		}
		// Composing (marked text) is remembered once, when it starts.
		if self.marked_range.is_none() {
			self.remember(kind);
		}
		self.content = (self.content[0..range.start].to_owned() + new_text + &self.content[range.end..]).into();
		self.selected_range = range.start + new_text.len()..range.start + new_text.len();
		self.selection_reversed = false;
		self.marked_range.take();
		window.notify_text_input_changed(&self.focus);
		cx.emit(TextFieldEvent::Changed);
		cx.notify();
	}

	fn left(&mut self, _: &Left, window: &mut Window, cx: &mut Context<Self>) {
		if self.selected_range.is_empty() {
			self.move_to(self.previous_boundary(self.cursor_offset()), window, cx);
		} else {
			self.move_to(self.selected_range.start, window, cx)
		}
	}

	fn right(&mut self, _: &Right, window: &mut Window, cx: &mut Context<Self>) {
		if self.selected_range.is_empty() {
			self.move_to(self.next_boundary(self.selected_range.end), window, cx);
		} else {
			self.move_to(self.selected_range.end, window, cx)
		}
	}

	fn select_left(&mut self, _: &SelectLeft, window: &mut Window, cx: &mut Context<Self>) {
		self.select_to(self.previous_boundary(self.cursor_offset()), window, cx);
	}

	fn select_right(&mut self, _: &SelectRight, window: &mut Window, cx: &mut Context<Self>) {
		self.select_to(self.next_boundary(self.cursor_offset()), window, cx);
	}

	fn select_all(&mut self, _: &SelectAll, window: &mut Window, cx: &mut Context<Self>) {
		self.move_to(0, window, cx);
		self.select_to(self.content.len(), window, cx)
	}

	fn home(&mut self, _: &Home, window: &mut Window, cx: &mut Context<Self>) {
		self.move_to(0, window, cx);
	}

	fn end(&mut self, _: &End, window: &mut Window, cx: &mut Context<Self>) {
		self.move_to(self.content.len(), window, cx);
	}

	fn backspace(&mut self, _: &Backspace, window: &mut Window, cx: &mut Context<Self>) {
		if self.selected_range.is_empty() {
			let previous = self.previous_boundary(self.cursor_offset());
			if self.cursor_offset() == previous {
				window.play_system_bell();
				return;
			}
			self.select_to(previous, window, cx)
		}
		self.edit(EditKind::Deleting, None, "", window, cx)
	}

	fn delete(&mut self, _: &Delete, window: &mut Window, cx: &mut Context<Self>) {
		if self.selected_range.is_empty() {
			let next = self.next_boundary(self.cursor_offset());
			if self.cursor_offset() == next {
				window.play_system_bell();
				return;
			}
			self.select_to(next, window, cx)
		}
		self.edit(EditKind::Deleting, None, "", window, cx)
	}

	fn submit(&mut self, _: &Submit, window: &mut Window, cx: &mut Context<Self>) {
		if self.rows > 0 {
			return self.edit(EditKind::Other, None, "\n", window, cx);
		}
		cx.emit(TextFieldEvent::Submit);
	}

	/// ⌘↩: submits, also from a field of several lines.
	fn commit(&mut self, _: &Commit, _: &mut Window, cx: &mut Context<Self>) {
		cx.emit(TextFieldEvent::Submit);
	}

	fn on_mouse_down(&mut self, event: &MouseDownEvent, window: &mut Window, cx: &mut Context<Self>) {
		self.is_selecting = true;
		window.focus(&self.focus, cx);
		if event.modifiers.shift {
			self.select_to(self.index_for_mouse_position(event.position), window, cx);
		} else {
			self.move_to(self.index_for_mouse_position(event.position), window, cx)
		}
	}

	fn on_mouse_up(&mut self, _: &MouseUpEvent, _window: &mut Window, _: &mut Context<Self>) {
		self.is_selecting = false;
	}

	fn on_mouse_move(&mut self, event: &MouseMoveEvent, window: &mut Window, cx: &mut Context<Self>) {
		if self.is_selecting {
			self.select_to(self.index_for_mouse_position(event.position), window, cx);
		}
	}

	fn paste(&mut self, _: &Paste, window: &mut Window, cx: &mut Context<Self>) {
		if let Some(text) = cx.read_from_clipboard().and_then(|item| item.text()) {
			let text = if self.rows > 0 { text.replace("\r\n", "\n") } else { text.replace('\n', " ") };
			self.edit(EditKind::Other, None, &text, window, cx);
		}
	}

	fn copy(&mut self, _: &Copy, _: &mut Window, cx: &mut Context<Self>) {
		if !self.selected_range.is_empty() {
			cx.write_to_clipboard(ClipboardItem::new_string(
				self.content[self.clamp_range(self.selected_range.clone())].to_string(),
			));
		}
	}

	fn cut(&mut self, _: &Cut, window: &mut Window, cx: &mut Context<Self>) {
		if !self.selected_range.is_empty() {
			cx.write_to_clipboard(ClipboardItem::new_string(
				self.content[self.clamp_range(self.selected_range.clone())].to_string(),
			));
			self.edit(EditKind::Other, None, "", window, cx)
		}
	}

	fn move_to(&mut self, offset: usize, window: &Window, cx: &mut Context<Self>) {
		self.selected_range = offset..offset;
		self.selection_reversed = false;
		window.notify_text_selection_changed(&self.focus);
		cx.notify()
	}

	fn cursor_offset(&self) -> usize {
		if self.selection_reversed { self.selected_range.start } else { self.selected_range.end }
	}

	fn index_for_mouse_position(&self, position: Point<Pixels>) -> usize {
		if self.content.is_empty() {
			return 0;
		}
		if self.rows > 0 {
			let Some(bounds) = self.last_bounds else { return 0 };
			return self.offset_for_point(point(position.x - bounds.left(), position.y - bounds.top() + self.scroll_y));
		}
		let (Some(bounds), Some(line)) = (self.last_bounds.as_ref(), self.last_layout.as_ref()) else { return 0 };
		if position.y < bounds.top() {
			return 0;
		}
		if position.y > bounds.bottom() {
			return self.content.len();
		}
		self.clamp_offset(line.closest_index_for_x(position.x - bounds.left() + self.scroll_x))
	}

	/// An offset that is safe to slice the content at. The layout a click is measured against is the last one
	/// drawn, which can be from before the last edit: its index may lie past the end or inside a character.
	fn clamp_offset(&self, offset: usize) -> usize {
		let mut offset = offset.min(self.content.len());
		while !self.content.is_char_boundary(offset) {
			offset -= 1;
		}
		offset
	}

	/// A range that is safe to slice the content with.
	fn clamp_range(&self, range: Range<usize>) -> Range<usize> {
		let (start, end) = (self.clamp_offset(range.start), self.clamp_offset(range.end));
		start.min(end)..end.max(start)
	}

	fn select_to(&mut self, offset: usize, window: &Window, cx: &mut Context<Self>) {
		if self.selection_reversed {
			self.selected_range.start = offset
		} else {
			self.selected_range.end = offset
		};
		if self.selected_range.end < self.selected_range.start {
			self.selection_reversed = !self.selection_reversed;
			self.selected_range = self.selected_range.end..self.selected_range.start;
		}
		window.notify_text_selection_changed(&self.focus);
		cx.notify()
	}

	fn offset_from_utf16(&self, offset: usize) -> usize {
		let mut utf8_offset = 0;
		let mut utf16_count = 0;
		for character in self.content.chars() {
			if utf16_count >= offset {
				break;
			}
			utf16_count += character.len_utf16();
			utf8_offset += character.len_utf8();
		}
		utf8_offset
	}

	fn offset_to_utf16(&self, offset: usize) -> usize {
		let mut utf16_offset = 0;
		let mut utf8_count = 0;
		for character in self.content.chars() {
			if utf8_count >= offset {
				break;
			}
			utf8_count += character.len_utf8();
			utf16_offset += character.len_utf16();
		}
		utf16_offset
	}

	fn range_to_utf16(&self, range: &Range<usize>) -> Range<usize> {
		self.offset_to_utf16(range.start)..self.offset_to_utf16(range.end)
	}

	fn range_from_utf16(&self, range_utf16: &Range<usize>) -> Range<usize> {
		self.offset_from_utf16(range_utf16.start)..self.offset_from_utf16(range_utf16.end)
	}

	fn previous_boundary(&self, offset: usize) -> usize {
		self.content.grapheme_indices(true).rev().find_map(|(index, _)| (index < offset).then_some(index)).unwrap_or(0)
	}

	fn next_boundary(&self, offset: usize) -> usize {
		self.content
			.grapheme_indices(true)
			.find_map(|(index, _)| (index > offset).then_some(index))
			.unwrap_or(self.content.len())
	}
}

impl EntityInputHandler for TextField {
	fn text_for_range(
		&mut self,
		range_utf16: Range<usize>,
		actual_range: &mut Option<Range<usize>>,
		_window: &mut Window,
		_cx: &mut Context<Self>,
	) -> Option<String> {
		let range = self.clamp_range(self.range_from_utf16(&range_utf16));
		actual_range.replace(self.range_to_utf16(&range));
		Some(self.content[range].to_string())
	}

	fn selected_text_range(
		&mut self,
		_ignore_disabled_input: bool,
		_window: &mut Window,
		_cx: &mut Context<Self>,
	) -> Option<UTF16Selection> {
		Some(UTF16Selection { range: self.range_to_utf16(&self.selected_range), reversed: self.selection_reversed })
	}

	fn set_selected_text_range(&mut self, range_utf16: Range<usize>, window: &mut Window, cx: &mut Context<Self>) {
		self.selected_range = self.range_from_utf16(&range_utf16);
		self.selection_reversed = false;
		window.notify_text_selection_changed(&self.focus);
		cx.notify();
	}

	fn text_length_utf16(&mut self, _window: &mut Window, _cx: &mut Context<Self>) -> Option<usize> {
		Some(self.content.encode_utf16().count())
	}

	fn marked_text_range(&self, _window: &mut Window, _cx: &mut Context<Self>) -> Option<Range<usize>> {
		self.marked_range.as_ref().map(|range| self.range_to_utf16(range))
	}

	fn unmark_text(&mut self, window: &mut Window, cx: &mut Context<Self>) {
		// The composition ends with its text as it stands: a change for an owner that waited for it.
		let was_composing = self.marked_range.take().is_some();
		window.notify_text_input_changed(&self.focus);
		if was_composing {
			cx.emit(TextFieldEvent::Changed);
		}
		cx.notify();
	}

	fn replace_text_in_range(
		&mut self,
		range_utf16: Option<Range<usize>>,
		new_text: &str,
		window: &mut Window,
		cx: &mut Context<Self>,
	) {
		self.edit(EditKind::Typing, range_utf16, new_text, window, cx);
	}

	fn replace_and_mark_text_in_range(
		&mut self,
		range_utf16: Option<Range<usize>>,
		new_text: &str,
		new_selected_range_utf16: Option<Range<usize>>,
		window: &mut Window,
		cx: &mut Context<Self>,
	) {
		let range = range_utf16
			.as_ref()
			.map(|range_utf16| self.range_from_utf16(range_utf16))
			.or(self.marked_range.clone())
			.unwrap_or(self.selected_range.clone());
		let range = self.clamp_range(range);
		if self.marked_range.is_none() {
			self.remember(EditKind::Other);
		}
		self.content = (self.content[0..range.start].to_owned() + new_text + &self.content[range.end..]).into();
		self.marked_range = if new_text.is_empty() { None } else { Some(range.start..range.start + new_text.len()) };
		let insertion_start_utf16 = self.offset_to_utf16(range.start);
		let inserted_length_utf16 = new_text.encode_utf16().count();
		self.selected_range = new_selected_range_utf16
			.map(|selected| {
				self.range_from_utf16(
					&(insertion_start_utf16 + selected.start.min(inserted_length_utf16)
						..insertion_start_utf16 + selected.end.min(inserted_length_utf16)),
				)
			})
			.unwrap_or_else(|| range.start + new_text.len()..range.start + new_text.len());
		self.selection_reversed = false;
		window.notify_text_input_changed(&self.focus);
		cx.emit(TextFieldEvent::Changed);
		cx.notify();
	}

	fn bounds_for_range(
		&mut self,
		range_utf16: Range<usize>,
		bounds: Bounds<Pixels>,
		_window: &mut Window,
		_cx: &mut Context<Self>,
	) -> Option<Bounds<Pixels>> {
		if self.rows > 0 {
			let range = self.range_from_utf16(&range_utf16);
			let (start, end) = (self.caret_point(range.start)?, self.caret_point(range.end)?);
			let origin = point(bounds.left(), bounds.top() - self.scroll_y);
			let end = if end.y == start.y { end } else { start };
			return Some(Bounds::from_corners(origin + start, origin + point(end.x, end.y + self.line_height)));
		}
		let last_layout = self.last_layout.as_ref()?;
		if last_layout.text != self.content {
			return None;
		}
		let range = self.range_from_utf16(&range_utf16);
		let left = bounds.left() - self.scroll_x;
		Some(Bounds::from_corners(
			point(left + last_layout.x_for_index(range.start), bounds.top()),
			point(left + last_layout.x_for_index(range.end), bounds.bottom()),
		))
	}

	fn selection_bounds_for_range(
		&mut self,
		range_utf16: Range<usize>,
		bounds: Bounds<Pixels>,
		window: &mut Window,
		cx: &mut Context<Self>,
	) -> Vec<Bounds<Pixels>> {
		self.bounds_for_range(range_utf16, bounds, window, cx).into_iter().collect()
	}

	fn character_index_for_point(
		&mut self,
		point: Point<Pixels>,
		_window: &mut Window,
		_cx: &mut Context<Self>,
	) -> Option<usize> {
		let line_point = self.last_bounds?.localize(&point)?;
		if self.rows > 0 {
			let at = self.offset_for_point(gpui::point(line_point.x, line_point.y + self.scroll_y));
			return Some(self.offset_to_utf16(at));
		}
		let last_layout = self.last_layout.as_ref()?;
		if last_layout.text != self.content {
			return None;
		}
		Some(self.offset_to_utf16(last_layout.closest_index_for_x(line_point.x + self.scroll_x)))
	}
}

/// Where `offset` is drawn among wrapped rows, from the text's top start.
fn point_in(rows: &[Row], offset: usize, line_height: Pixels) -> Option<Point<Pixels>> {
	let row = rows.iter().rev().find(|row| row.start <= offset)?;
	let at = (offset - row.start).min(row.line.len());
	let position = row.line.position_for_index(at, line_height)?;
	Some(point(position.x, position.y + row.top))
}

/// The offset nearest to a point among wrapped rows, from the text's top start.
fn offset_in(rows: &[Row], at: Point<Pixels>, line_height: Pixels) -> usize {
	let Some(row) = rows.iter().find(|row| at.y < row.top + row.line.size(line_height).height).or_else(|| rows.last())
	else {
		return 0;
	};
	let local = point(at.x.max(px(0.)), (at.y - row.top).max(px(0.)));
	let index = match row.line.closest_index_for_position(local, line_height) {
		Ok(index) | Err(index) => index,
	};
	row.start + index.min(row.line.len())
}

/// The selection of a field of several lines as quads, one per drawn line it covers, from the text's top start.
fn selection_quads(rows: &[Row], range: &Range<usize>, width: Pixels, line_height: Pixels) -> Vec<Bounds<Pixels>> {
	let mut quads = Vec::new();
	for row in rows {
		let end = row.start + row.line.len();
		let (from, to) = (range.start.max(row.start), range.end.min(end));
		if from > to || (from == to && range.end <= end) {
			continue;
		}
		let (Some(a), Some(b)) = (point_in(rows, from, line_height), point_in(rows, to, line_height)) else {
			continue;
		};
		// A selection that goes on past the line's end covers it to the edge.
		let b_x = if range.end > end { width } else { b.x };
		if a.y == b.y {
			quads.push(Bounds::from_corners(a, point(b_x, a.y + line_height)));
			continue;
		}
		quads.push(Bounds::from_corners(a, point(width, a.y + line_height)));
		let mut y = a.y + line_height;
		while y < b.y {
			quads.push(Bounds::from_corners(point(px(0.), y), point(width, y + line_height)));
			y += line_height;
		}
		quads.push(Bounds::from_corners(point(px(0.), b.y), point(b_x, b.y + line_height)));
	}
	quads
}

struct TextElement {
	field: Entity<TextField>,
}

struct PrepaintState {
	line: Option<ShapedLine>,
	cursor: Option<PaintQuad>,
	selection: Option<PaintQuad>,
	scroll: Pixels,
	/// A field of several lines: its rows and selection.
	rows: Vec<Row>,
	selections: Vec<PaintQuad>,
}

impl Element for TextElement {
	type RequestLayoutState = ();
	type PrepaintState = PrepaintState;

	fn id(&self) -> Option<ElementId> {
		None
	}

	fn source_location(&self) -> Option<&'static core::panic::Location<'static>> {
		None
	}

	fn request_layout(
		&mut self,
		_id: Option<&GlobalElementId>,
		_inspector_id: Option<&gpui::InspectorElementId>,
		window: &mut Window,
		cx: &mut App,
	) -> (LayoutId, Self::RequestLayoutState) {
		let mut style = Style::default();
		style.size.width = relative(1.).into();
		let rows = self.field.read(cx).rows.max(1);
		style.size.height = (window.line_height() * rows as f32).into();
		(window.request_layout(style, [], cx), ())
	}

	fn prepaint(
		&mut self,
		_id: Option<&GlobalElementId>,
		_inspector_id: Option<&gpui::InspectorElementId>,
		bounds: Bounds<Pixels>,
		_request_layout: &mut Self::RequestLayoutState,
		window: &mut Window,
		cx: &mut App,
	) -> Self::PrepaintState {
		let theme = theme(window, cx);
		let field = self.field.read(cx);
		let content = field.content.clone();
		let selected_range = field.selected_range.clone();
		let cursor = field.cursor_offset();
		let style = window.text_style();
		let (display_text, text_color) = if content.is_empty() {
			(field.placeholder.clone(), theme.palette.ink_2.into())
		} else {
			(content, style.color)
		};
		let run = TextRun {
			len: display_text.len(),
			font: style.font(),
			color: text_color,
			background_color: None,
			underline: None,
			strikethrough: None,
		};
		let runs = if let Some(marked_range) = field.marked_range.as_ref() {
			vec![
				TextRun { len: marked_range.start, ..run.clone() },
				TextRun {
					len: marked_range.end - marked_range.start,
					underline: Some(UnderlineStyle { color: Some(run.color), thickness: px(1.0), wavy: false }),
					..run.clone()
				},
				TextRun { len: display_text.len() - marked_range.end, ..run },
			]
			.into_iter()
			.filter(|run| run.len > 0)
			.collect()
		} else {
			vec![run]
		};
		let font_size = style.font_size.to_pixels(window.rem_size());
		if field.rows > 0 {
			return self.prepaint_rows(display_text, font_size, &runs, bounds, window, cx);
		}
		let line = window.text_system().shape_line(display_text, font_size, &runs, None);
		let cursor_x = line.x_for_index(cursor);
		// Keep the caret in view: scroll as little as needed, and not at all when the text fits.
		let width = bounds.size.width - px(2.);
		let mut scroll = field.scroll_x;
		if line.width() <= width {
			scroll = px(0.);
		} else {
			if cursor_x - scroll > width {
				scroll = cursor_x - width;
			}
			if cursor_x < scroll {
				scroll = cursor_x;
			}
			scroll = scroll.min(line.width() - width).max(px(0.));
		}
		let left = bounds.left() - scroll;
		let (selection, cursor) = if selected_range.is_empty() {
			(
				None,
				Some(fill(
					Bounds::new(point(left + cursor_x, bounds.top()), size(px(2.), bounds.bottom() - bounds.top())),
					gpui::Hsla::from(theme.palette.kite_a),
				)),
			)
		} else {
			(
				Some(fill(
					Bounds::from_corners(
						point(left + line.x_for_index(selected_range.start), bounds.top()),
						point(left + line.x_for_index(selected_range.end), bounds.bottom()),
					),
					gpui::Hsla::from(theme.palette.row_open),
				)),
				None,
			)
		};
		if scroll != field.scroll_x {
			self.field.update(cx, |field, _| field.scroll_x = scroll);
		}
		PrepaintState { line: Some(line), cursor, selection, scroll, rows: Vec::new(), selections: Vec::new() }
	}

	fn paint(
		&mut self,
		_id: Option<&GlobalElementId>,
		_inspector_id: Option<&gpui::InspectorElementId>,
		bounds: Bounds<Pixels>,
		_request_layout: &mut Self::RequestLayoutState,
		prepaint: &mut Self::PrepaintState,
		window: &mut Window,
		cx: &mut App,
	) {
		let focus = self.field.read(cx).focus.clone();
		window.handle_input(&focus, ElementInputHandler::new(bounds, self.field.clone()), cx);
		if self.field.read(cx).rows > 0 {
			return self.paint_rows(bounds, prepaint, &focus, window, cx);
		}
		let Some(line) = prepaint.line.take() else { return };
		let origin = point(bounds.left() - prepaint.scroll, bounds.top());
		let painted = window.with_content_mask(Some(ContentMask { bounds }), |window| {
			if let Some(selection) = prepaint.selection.take() {
				window.paint_quad(selection)
			}
			if line.paint(origin, window.line_height(), gpui::TextAlign::Left, None, window, cx).is_err() {
				return false;
			}
			if focus.is_focused(window)
				&& let Some(cursor) = prepaint.cursor.take()
			{
				window.paint_quad(cursor);
			}
			true
		});
		if !painted {
			return;
		}
		self.field.update(cx, |field, _| {
			field.last_layout = Some(line);
			field.last_bounds = Some(bounds);
		});
	}
}

impl TextElement {
	/// A field of several lines: the text wrapped to the width, scrolled so the caret is in view.
	fn prepaint_rows(
		&mut self,
		text: SharedString,
		font_size: Pixels,
		runs: &[TextRun],
		bounds: Bounds<Pixels>,
		window: &mut Window,
		cx: &mut App,
	) -> PrepaintState {
		let theme = theme(window, cx);
		let line_height = window.line_height();
		let width = bounds.size.width - px(2.);
		let wrapped = window.text_system().shape_text(text, font_size, runs, Some(width), None).unwrap_or_default();
		let (mut rows, mut start, mut top) = (Vec::new(), 0, px(0.));
		for line in wrapped {
			let (len, height) = (line.len(), line.size(line_height).height);
			rows.push(Row { start, top, line });
			start += len + 1;
			top += height;
		}
		let field = self.field.read(cx);
		let (selected, cursor) = (field.selected_range.clone(), field.cursor_offset());
		let caret = point_in(&rows, cursor, line_height).unwrap_or_default();
		let height = bounds.size.height;
		let mut scroll = field.scroll_y;
		if caret.y + line_height - scroll > height {
			scroll = caret.y + line_height - height;
		}
		if caret.y < scroll {
			scroll = caret.y;
		}
		scroll = scroll.min((top - height).max(px(0.))).max(px(0.));
		let origin = point(bounds.left(), bounds.top() - scroll);
		let selections = if selected.is_empty() || field.content.is_empty() {
			Vec::new()
		} else {
			selection_quads(&rows, &selected, width, line_height)
				.into_iter()
				.map(|quad| {
					fill(Bounds::new(quad.origin + origin, quad.size), gpui::Hsla::from(theme.palette.row_open))
				})
				.collect()
		};
		let cursor = selected.is_empty().then(|| {
			fill(Bounds::new(origin + caret, size(px(2.), line_height)), gpui::Hsla::from(theme.palette.kite_a))
		});
		if scroll != field.scroll_y {
			self.field.update(cx, |field, _| field.scroll_y = scroll);
		}
		PrepaintState { line: None, cursor, selection: None, scroll, rows, selections }
	}

	fn paint_rows(
		&mut self,
		bounds: Bounds<Pixels>,
		prepaint: &mut PrepaintState,
		focus: &FocusHandle,
		window: &mut Window,
		cx: &mut App,
	) {
		let line_height = window.line_height();
		let rows = std::mem::take(&mut prepaint.rows);
		let origin = point(bounds.left(), bounds.top() - prepaint.scroll);
		window.with_content_mask(Some(ContentMask { bounds }), |window| {
			for quad in prepaint.selections.drain(..) {
				window.paint_quad(quad);
			}
			for row in &rows {
				let at = point(origin.x, origin.y + row.top);
				if row.line.paint(at, line_height, gpui::TextAlign::Left, None, window, cx).is_err() {
					return;
				}
			}
			if focus.is_focused(window)
				&& let Some(cursor) = prepaint.cursor.take()
			{
				window.paint_quad(cursor);
			}
		});
		self.field.update(cx, |field, _| {
			field.last_rows = rows;
			field.last_bounds = Some(bounds);
			field.line_height = line_height;
		});
	}
}

impl Render for TextField {
	fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
		let theme = theme(window, cx);
		let p = &theme.palette;
		let focused = self.focus.is_focused(window);
		div()
			.id("text-field")
			.role(Role::TextInput)
			.aria_label(self.label.clone())
			.key_context(CONTEXT)
			.track_focus(&self.focus)
			.cursor(CursorStyle::IBeam)
			.on_action(cx.listener(Self::backspace))
			.on_action(cx.listener(Self::delete))
			.on_action(cx.listener(Self::left))
			.on_action(cx.listener(Self::right))
			.on_action(cx.listener(Self::select_left))
			.on_action(cx.listener(Self::select_right))
			.on_action(cx.listener(Self::select_all))
			.on_action(cx.listener(Self::home))
			.on_action(cx.listener(Self::end))
			.on_action(cx.listener(Self::paste))
			.on_action(cx.listener(Self::cut))
			.on_action(cx.listener(Self::copy))
			.on_action(cx.listener(Self::submit))
			.on_action(cx.listener(Self::delete_word_left))
			.on_action(cx.listener(Self::delete_word_right))
			.on_action(cx.listener(Self::delete_to_start))
			.on_action(cx.listener(Self::word_left))
			.on_action(cx.listener(Self::word_right))
			.on_action(cx.listener(Self::select_word_left))
			.on_action(cx.listener(Self::select_word_right))
			.on_action(cx.listener(Self::select_to_start))
			.on_action(cx.listener(Self::select_to_end))
			.on_action(cx.listener(Self::undo))
			.on_action(cx.listener(Self::redo))
			.on_action(cx.listener(Self::cancel))
			.on_action(cx.listener(Self::up))
			.on_action(cx.listener(Self::down))
			.on_action(cx.listener(Self::commit))
			.on_mouse_down(MouseButton::Left, cx.listener(Self::on_mouse_down))
			.on_mouse_up(MouseButton::Left, cx.listener(Self::on_mouse_up))
			.on_mouse_up_out(MouseButton::Left, cx.listener(Self::on_mouse_up))
			.on_mouse_move(cx.listener(Self::on_mouse_move))
			.when(self.rows == 0, |field| field.h(px(theme.metrics.control + 4.)).items_center())
			.when(self.rows > 0, |field| field.py(px(8.)).items_start())
			.w_full()
			.px(px(12.))
			.flex()
			.rounded(px(theme.metrics.r_ctl))
			.bg(p.chip)
			.border_1()
			.border_color(if focused { p.kite_a } else { p.edge })
			.text_color(p.ink)
			.text_size(px(15.))
			.line_height(px(20.))
			.gap(px(6.))
			.child(div().flex_1().min_w_0().child(TextElement { field: cx.entity() }))
			.when(self.clearable && !self.content.is_empty(), |field| {
				field.child(
					div()
						.id("text-field-clear")
						.role(Role::Button)
						.aria_label("Clear")
						.flex_none()
						.size(px(18.))
						.rounded(px(9.))
						.flex()
						.items_center()
						.justify_center()
						.bg(p.hair_strong)
						.text_color(p.ink_2)
						.text_size(px(12.))
						.cursor_pointer()
						// Not the field's: a click here must not place the caret.
						.on_mouse_down(MouseButton::Left, |_, _, cx| cx.stop_propagation())
						.on_click(cx.listener(|field, _, window, cx| field.clear(window, cx)))
						.child("✕"),
				)
			})
	}
}

impl Focusable for TextField {
	fn focus_handle(&self, _: &App) -> FocusHandle {
		self.focus.clone()
	}
}
