//! The smoke run (`KITE_SMOKE=1`, CI's second layer, PLAN.md section 4.4), on the invented demo mailbox with its
//! sync engine offline. After the first frame it checks, one step after the other:
//!
//! 1. `keys`: a key bound through the command registry runs its command (⇧⌘L flips the theme and back), and
//!    (macOS) the app delegate says the restorable state uses secure coding;
//! 2. `rows`: the list shows the demo Inbox from the cache;
//! 3. `open`: opening the newest conversation builds the reader from the cache and shows it read at once;
//! 4. `webview` (macOS): its HTML is in the reader's WKWebView and WebKit finished loading it;
//! 5. `mark_read`: the engine wrote the read state, and the rail's counts followed;
//! 6. `context_keys`: `g` then `t`, the mail view's own keys, show Sent;
//! 7. `search`: `/` focuses the search field, a bare key typed there goes into it instead of moving the list, the
//!    local search lists the demo's launch plan (from Sent: every folder is searched), and Escape clears it and
//!    then returns to the list;
//! 8. `palette`: ⌘K opens the command palette, typing filters it, and Return runs Go to Inbox and closes it;
//! 9. `view`: `?` opens the keyboard shortcuts sheet and Escape closes it, `?` over another sheet leaves that sheet
//!    as it is; View > Density goes to Compact and back to Default;
//! 10. `triage`: `s` stars the chosen conversation at once, `e` takes it out of the Inbox at once and the engine
//!     then out of the store's Inbox, ⌘Z brings it back, and `v` asks where to move it (Escape closes that);
//! 11. `compose`: New Message opens a composer whose editor (macOS: the WKWebView) takes keys typed as a keyboard
//!     types them, the text reaches the draft kept on this Mac, a file attached is kept with it, closing keeps it
//!     there, and a reply starts with "Re:" and the quote and is gone again after Delete Draft;
//! 12. `a11y` (macOS): the sign-in window, asked the way VoiceOver asks (AppKit's accessibility tree, read in the
//!     app), holds a dialog with its title as a heading, its text, the address field and both buttons.
//!
//! It prints one line per step and exits 0 when all passed, 1 when one failed, or 2 when it hangs past the watchdog.

use std::time::{Duration, Instant};

use gpui::{App, AsyncWindowContext, Context, EntityInputHandler as _, Keystroke, WeakEntity, Window};
use kite_core::models::{Folder, ListKind};
use kite_core::timing::TimingLog;

use crate::shell::{AppState, Shell, theme};

/// How long the whole run may take on a slow CI machine before it counts as hung.
const WATCHDOG: Duration = Duration::from_secs(90);
/// How long one step may wait for what it checks.
const STEP: Duration = Duration::from_secs(15);

#[derive(Default)]
pub struct Smoke {
	results: Vec<(&'static str, Result<String, String>)>,
}

type Step = Result<String, String>;

impl Smoke {
	/// Starts the run. Called while the shell is being updated, so the keys are pressed from a deferred callback:
	/// a dispatched key reaches the shell's own listeners, and GPUI refuses to update an entity twice at once.
	pub fn start(shell: &mut Shell, window: &mut Window, cx: &mut Context<Shell>) {
		shell.smoke = Some(Smoke::default());
		cx.spawn(async move |_, cx| {
			cx.background_executor().timer(WATCHDOG).await;
			eprintln!("[kite] smoke: timed out after {} s", WATCHDOG.as_secs());
			std::process::exit(2);
		})
		.detach();
		cx.spawn_in(window, async move |shell, cx| {
			let keys = cx.update(check_keys).unwrap_or_else(|error| Err(error.to_string()));
			#[cfg(target_os = "macos")]
			let keys = keys.and_then(|detail| match kite_mac::accessibility::secure_restorable_state() {
				Some(true) => Ok(format!("{detail}; restorable state uses secure coding")),
				answer => Err(format!("{detail}; the app delegate's secure restorable state answer was {answer:?}")),
			});
			push(&shell, cx, "keys", keys);
			run_mail_steps(&shell, cx).await;
			#[cfg(target_os = "macos")]
			{
				let a11y = check_sign_in_accessibility(&shell, cx).await;
				push(&shell, cx, "a11y", a11y);
			}
			shell.update(cx, finish).ok();
		})
		.detach();
	}
}

fn push(shell: &WeakEntity<Shell>, cx: &mut AsyncWindowContext, step: &'static str, result: Step) {
	shell
		.update(cx, |shell, _| {
			if let Some(smoke) = shell.smoke.as_mut() {
				smoke.results.push((step, result));
			}
		})
		.ok();
}

/// Waits until `check` answers `Some`, or fails the step after [`STEP`].
async fn wait_for<T>(
	shell: &WeakEntity<Shell>,
	cx: &mut AsyncWindowContext,
	what: &str,
	mut check: impl FnMut(&mut Shell, &mut Window, &mut Context<Shell>) -> Option<T>,
) -> Result<(T, f64), String> {
	let started = Instant::now();
	loop {
		let answer = shell.update_in(cx, |shell, window, cx| check(shell, window, cx)).map_err(|e| e.to_string())?;
		if let Some(value) = answer {
			return Ok((value, started.elapsed().as_secs_f64() * 1000.0));
		}
		if started.elapsed() > STEP {
			return Err(format!("{what} did not happen within {} s", STEP.as_secs()));
		}
		cx.background_executor().timer(Duration::from_millis(25)).await;
	}
}

async fn run_mail_steps(shell: &WeakEntity<Shell>, cx: &mut AsyncWindowContext) {
	let rows = wait_for(shell, cx, "the Inbox rows", |shell, _, cx| {
		let mail = shell.mail.as_ref()?.read(cx);
		(mail.list.len() >= 3).then(|| mail.list.len())
	})
	.await
	.map(|(count, ms)| format!("{count} conversations listed after {ms:.0} ms"));
	let rows_ok = rows.is_ok();
	push(shell, cx, "rows", rows);
	if !rows_ok {
		return;
	}

	let open = shell
		.update_in(cx, |shell, window, cx| {
			let mail = shell.mail.clone().ok_or("no mail view")?;
			mail.update(cx, |mail, cx| {
				mail.open(0, window, cx);
				let reader = mail.reader.as_ref().ok_or("nothing opened")?;
				let unread = mail.list.row(0).map_or(-1, |row| row.unread_count);
				if reader.messages.len() == 2 && reader.html && unread == 0 && reader.remote_images {
					Ok(format!("\"{}\": 2 messages, HTML, read at once, remote images held back", reader.subject))
				} else {
					Err(format!(
						"{} messages, html {}, unread {unread}, remote images {}",
						reader.messages.len(),
						reader.html,
						reader.remote_images
					))
				}
			})
		})
		.unwrap_or_else(|error| Err(error.to_string()));
	push(shell, cx, "open", open);

	#[cfg(target_os = "macos")]
	{
		let web = wait_for(shell, cx, "WebKit loading the conversation", |shell, _, cx| {
			let web = shell.mail.as_ref()?.read(cx).web.as_ref()?;
			(web.loads > 0 && web.loaded == web.loads).then_some(())
		})
		.await;
		if let Ok((_, ms)) = &web {
			cx.update(|_, cx| cx.global::<AppState>().log.record_name("webview_first_load", *ms, "kind=smoke")).ok();
		}
		push(shell, cx, "webview", web.map(|(_, ms)| format!("document loaded in {ms:.1} ms")));
	}

	let marked = wait_for(shell, cx, "the read state in the store", |shell, _, cx| {
		let mail = shell.mail.as_ref()?.read(cx);
		// The demo Inbox had two unread conversations; the opened one is read now, in the store too.
		(mail.counts.unread(None, Folder::Inbox) == 1).then_some(())
	})
	.await
	.map(|(_, ms)| format!("written by the engine and counted after {ms:.0} ms"));
	push(shell, cx, "mark_read", marked);

	let keys = cx
		.update(|window, cx| -> Step {
			for key in ["escape", "g", "t"] {
				let keystroke = Keystroke::parse(key).map_err(|error| format!("{key}: {error:?}"))?;
				window.dispatch_keystroke(keystroke, cx);
			}
			Ok(String::new())
		})
		.unwrap_or_else(|error| Err(error.to_string()));
	let context_keys = match keys {
		Err(error) => Err(error),
		Ok(_) => wait_for(shell, cx, "g t showing Sent", |shell, _, cx| {
			let mail = shell.mail.as_ref()?.read(cx);
			(mail.scope.list == ListKind::Folder(Folder::Sent)).then(|| mail.list.len())
		})
		.await
		.map(|(count, _)| format!("g t showed Sent ({count} conversation)")),
	};
	push(shell, cx, "context_keys", context_keys);

	let search = check_search(shell, cx).await;
	push(shell, cx, "search", search);
	let palette = check_palette(shell, cx).await;
	push(shell, cx, "palette", palette);
	let view = check_view(shell, cx).await;
	push(shell, cx, "view", view);
	let triage = check_triage(shell, cx).await;
	push(shell, cx, "triage", triage);
	let compose = check_compose(shell, cx).await;
	push(shell, cx, "compose", compose);
}

/// Shows the sign-in window (the last step: it closes the demo mailbox) and reads what AppKit tells an assistive
/// app about it, until the card's names are there. The first question only activates GPUI's tree (it answers with
/// the window alone and sends the rest with the next frame), so the detail says what that first answer held.
#[cfg(target_os = "macos")]
async fn check_sign_in_accessibility(shell: &WeakEntity<Shell>, cx: &mut AsyncWindowContext) -> Step {
	use kite_mac::accessibility::{AxElement, window_elements};
	// Each part of the card with the role AppKit is given for it. A GPUI heading is AccessKit's `Heading`, not
	// AppKit's `AXHeading`, so this proves the element and its name, not that VoiceOver calls it a heading
	// (docs/voiceover.md).
	const NAMES: [(&str, &str); 5] = [
		("Heading", "Sign in to Kite"),
		("AXStaticText", crate::signin_view::INTRO),
		("AXTextField", "Your Kite address"),
		("AXButton", "Look around first"),
		("AXButton", "Sign in"),
	];
	// They count only inside the dialog (an `AXWindow` named "Kite sign-in", inside the app's window), so the
	// dialog's own name never stands in for the heading, and nothing elsewhere stands in for the card.
	let missing = |elements: &[AxElement]| -> Vec<&'static str> {
		let dialog = elements.iter().position(|element| {
			element.depth > 0 && element.role == "AXWindow" && element.name == crate::signin_view::DIALOG_NAME
		});
		let card: &[AxElement] = dialog.map_or(&[], |at| {
			let depth = elements[at].depth;
			let end = elements[at + 1..]
				.iter()
				.position(|element| element.depth <= depth)
				.map_or(elements.len(), |n| at + 1 + n);
			&elements[at + 1..end]
		});
		let mut absent: Vec<&'static str> = NAMES
			.into_iter()
			.filter(|(role, name)| !card.iter().any(|element| element.role == *role && element.name == *name))
			.map(|(_, name)| name)
			.collect();
		if dialog.is_none() {
			absent.insert(0, "the dialog");
		}
		absent
	};
	let short = |name: &str| -> String { name.chars().take(24).collect() };
	let listed = |elements: &[AxElement]| -> String {
		let named: Vec<String> = elements
			.iter()
			.filter(|element| !element.name.is_empty() || element.depth == 0)
			.take(40)
			.map(|element| format!("{}{} \"{}\"", "-".repeat(element.depth), element.role, short(&element.name)))
			.collect();
		format!("{} elements: {}", elements.len(), named.join(", "))
	};

	shell.update_in(cx, |shell, window, cx| shell.show_sign_in(None, window, cx)).map_err(|error| error.to_string())?;
	settle(cx).await;
	let first = cx.update(|_, _| window_elements()).map_err(|error| error.to_string())?;
	let first_found = NAMES.len().saturating_sub(missing(&first).len());
	let started = Instant::now();
	loop {
		let (elements, active) =
			cx.update(|window, _| (window_elements(), window.is_a11y_active())).map_err(|error| error.to_string())?;
		let absent = missing(&elements);
		if absent.is_empty() {
			let ms = started.elapsed().as_secs_f64() * 1000.0;
			return Ok(format!(
				"all {} parts in the dialog, in their roles, after {ms:.0} ms; the first question saw {first_found}; {}",
				NAMES.len(),
				listed(&elements)
			));
		}
		if started.elapsed() > STEP {
			let absent: Vec<String> = absent.iter().map(|name| short(name)).collect();
			return Err(format!(
				"missing {absent:?} after {} s (GPUI's tree active: {active}; the first question saw {first_found}); {}",
				STEP.as_secs(),
				listed(&elements)
			));
		}
		cx.background_executor().timer(Duration::from_millis(50)).await;
	}
}

/// Runs a command of the registry as its key would, when it is enabled.
fn perform(cx: &mut AsyncWindowContext, id: &str) -> Result<(), String> {
	cx.update(|_, cx| {
		let command = crate::commands::find(id).ok_or_else(|| format!("no command {id}"))?;
		if !command.is_enabled(cx) {
			return Err(format!("{id} is not enabled"));
		}
		(command.perform)(cx);
		Ok(())
	})
	.map_err(|error| error.to_string())?
}

/// Waits for the composer opened last, once its editor can be typed in (macOS: the WKWebView has the draft).
async fn opened_composer(
	shell: &WeakEntity<Shell>,
	cx: &mut AsyncWindowContext,
	before: usize,
) -> Result<(gpui::Entity<crate::composer::Composer>, f64), String> {
	wait_for(shell, cx, "the composer opening with its editor ready", |_, _, cx| {
		let open = crate::composer::open_composers(cx);
		let composer = open.last().filter(|_| open.len() > before)?.clone();
		(cfg!(not(target_os = "macos")) || composer.read(cx).ready).then_some(composer)
	})
	.await
}

/// The draft kept on this Mac, read from `drafts.sqlite` as the writer left it (None: there is no such row; an
/// error: the drafts could not be read, which proves nothing).
fn kept_draft(cx: &mut AsyncWindowContext, id: &str) -> Result<Option<kite_core::compose::Draft>, String> {
	let path = cx
		.update(|_, cx| crate::composer::host(cx).map(|host| host.drafts))
		.map_err(|e| e.to_string())?
		.ok_or("no account to read the drafts of")?;
	let store = kite_core::compose::store::DraftStore::open(&path).map_err(|error| error.to_string())?;
	store.get(id).map_err(|error| error.to_string())
}

/// Writing: New Message opens a composer whose editor takes typed keys (macOS), the text reaches the draft kept on
/// this Mac, Send holds it for the undo delay and Undo gives it back, and closing the window keeps it there (closed, waiting for the offline engine to save it to Kite); Reply
/// starts with "Re:" and the quote, and Delete Draft takes it away again.
async fn check_compose(shell: &WeakEntity<Shell>, cx: &mut AsyncWindowContext) -> Step {
	perform(cx, "mail.new_message")?;
	let (composer, open_ms) = opened_composer(shell, cx, 0).await?;
	let id = cx.update(|_, cx| composer.read(cx).draft_id().to_string()).map_err(|e| e.to_string())?;
	let typed = if cfg!(target_os = "macos") { "Hello from the smoke run" } else { "" };
	if !typed.is_empty() {
		let window = cx.update(|_, cx| composer.read(cx).window_handle()).ok().flatten().ok_or("no composer window")?;
		cx.update(|_, cx| {
			window
				.update(cx, |_, window, cx| {
					composer.update(cx, |composer, cx| composer.focus_body(window, cx));
				})
				.ok();
		})
		.ok();
		settle(cx).await;
		// A key at a time, as a person types: keys sent all at once would queue in the web view and measure the queue.
		for character in typed.chars() {
			let sent = cx
				.update(|_, cx| composer.read(cx).type_into_body(&character.to_string()))
				.map_err(|e| e.to_string())?;
			if !sent {
				return Err("the editor is in no window".into());
			}
			cx.background_executor().timer(KEYSTROKE_GAP).await;
		}
		wait_for(shell, cx, "the typed text reaching the draft", |_, _, cx| {
			composer.read(cx).body_text().contains(typed).then_some(())
		})
		.await?;
	}
	// A file attached is kept with the draft on this Mac, bytes and all.
	let path = cx
		.update(|_, cx| crate::composer::host(cx).map(|host| host.drafts.with_file_name("smoke-attachment.txt")))
		.ok()
		.flatten()
		.ok_or("no composer host")?;
	std::fs::write(&path, b"Attached by the smoke run").map_err(|e| e.to_string())?;
	cx.update(|_, cx| composer.update(cx, |composer, cx| composer.attach_paths(vec![path.clone()], cx)))
		.map_err(|e| e.to_string())?;
	wait_for(shell, cx, "the file showing on the draft", |_, _, cx| {
		(composer.read(cx).attachment_names() == ["smoke-attachment.txt"]).then_some(())
	})
	.await?;
	let kept_file = cx
		.update(|_, cx| crate::composer::host(cx).map(|host| host.drafts))
		.ok()
		.flatten()
		.and_then(|drafts| kite_core::compose::store::DraftStore::open(&drafts).ok())
		.and_then(|store| {
			let file = store.attachments(&id).ok()?.into_iter().next()?;
			store.attachment_content(&file.id).ok()?
		});
	std::fs::remove_file(&path).ok();
	if kept_file.as_deref() != Some(&b"Attached by the smoke run"[..]) {
		return Err("the attached file is not kept with the draft".into());
	}
	// Send holds the message for the undo delay, and Undo gives it back to be written (no server here: it would wait).
	cx.update(|_, cx| {
		composer.update(cx, |composer, cx| {
			composer.set_to("Sam <sam@sender.test>", cx);
			composer.send(cx);
		})
	})
	.map_err(|e| e.to_string())?;
	wait_for(shell, cx, "Send holding the message", |_, _, cx| composer.read(cx).is_sending().then_some(())).await?;
	let mut waiting = None;
	for _ in 0..200 {
		waiting = kept_draft(cx, &id)?;
		if waiting.as_ref().is_some_and(|draft| draft.sending == kite_core::compose::Sending::Waiting) {
			break;
		}
		cx.background_executor().timer(Duration::from_millis(25)).await;
	}
	if !waiting.as_ref().is_some_and(|draft| draft.sending == kite_core::compose::Sending::Waiting && !draft.open) {
		return Err(format!("the draft waiting to be sent is {waiting:?}"));
	}
	cx.update(|_, cx| composer.update(cx, |composer, cx| composer.undo_send(cx))).map_err(|e| e.to_string())?;
	wait_for(shell, cx, "Undo giving the draft back", |_, _, cx| (!composer.read(cx).is_sending()).then_some(()))
		.await?;
	let undone = kept_draft(cx, &id)?;
	if !undone.as_ref().is_some_and(|draft| draft.sending == kite_core::compose::Sending::No && draft.open) {
		return Err(format!("the draft after Undo is {undone:?}"));
	}
	cx.update(|_, cx| composer.update(cx, |composer, cx| composer.close_window(cx))).map_err(|e| e.to_string())?;
	wait_for(shell, cx, "the composer closing", |_, _, cx| {
		crate::composer::open_composers(cx).is_empty().then_some(())
	})
	.await?;
	let mut kept = None;
	for _ in 0..200 {
		kept = kept_draft(cx, &id)?;
		if typed.is_empty() || kept.as_ref().is_some_and(|draft| !draft.open && draft.text.contains(typed)) {
			break;
		}
		cx.background_executor().timer(Duration::from_millis(25)).await;
	}
	if !typed.is_empty() && !kept.as_ref().is_some_and(|draft| !draft.open && draft.text.contains(typed)) {
		return Err(format!("the draft kept on this Mac is {kept:?}"));
	}

	shell
		.update_in(cx, |shell, window, cx| {
			if let Some(mail) = shell.mail.clone() {
				mail.update(cx, |mail, cx| mail.open(0, window, cx));
			}
		})
		.map_err(|e| e.to_string())?;
	perform(cx, "mail.reply")?;
	let (reply, _) = opened_composer(shell, cx, 0).await?;
	let (subject, quoted, reply_id) = cx
		.update(|_, cx| {
			let draft = reply.read(cx).draft();
			(draft.subject.clone(), draft.html.contains("kite-quote"), draft.id.clone())
		})
		.map_err(|e| e.to_string())?;
	if !subject.starts_with("Re: ") || !quoted {
		return Err(format!("the reply's subject is \"{subject}\", quoted {quoted}"));
	}
	// Kept first, so its deletion below is a deletion and not a row that was never written.
	let mut written = false;
	for _ in 0..200 {
		written = kept_draft(cx, &reply_id)?.is_some();
		if written {
			break;
		}
		cx.background_executor().timer(Duration::from_millis(25)).await;
	}
	if !written {
		return Err("the reply was never kept on this Mac".into());
	}
	cx.update(|_, cx| reply.update(cx, |composer, cx| composer.delete_draft(cx))).map_err(|e| e.to_string())?;
	wait_for(shell, cx, "Delete Draft closing the reply", |_, _, cx| {
		crate::composer::open_composers(cx).is_empty().then_some(())
	})
	.await?;
	let mut gone = false;
	for _ in 0..200 {
		gone = kept_draft(cx, &reply_id)?.is_none();
		if gone {
			break;
		}
		cx.background_executor().timer(Duration::from_millis(25)).await;
	}
	if !gone {
		return Err("Delete Draft left the reply on this Mac".into());
	}
	Ok(format!(
		"a composer opened in {open_ms:.0} ms{}, kept an attached file, held a send and gave it back on Undo, kept its draft on this Mac when \
		 closed; a reply quoted \"{subject}\" and was deleted",
		if typed.is_empty() { "" } else { ", took typed keys" }
	))
}

/// Chooses the Inbox's first row with the focus in the mail view: what its triage keys act on.
fn choose_first_row(shell: &WeakEntity<Shell>, cx: &mut AsyncWindowContext) -> Result<(), String> {
	shell
		.update_in(cx, |shell, window, cx| {
			let mail = shell.mail.clone().ok_or("no mail view")?;
			mail.update(cx, |mail, cx| {
				mail.close_reader(cx);
				mail.list.selected = Some(0);
				cx.notify();
			});
			let focus = gpui::Focusable::focus_handle(mail.read(cx), cx);
			window.focus(&focus, cx);
			Ok(())
		})
		.map_err(|error| error.to_string())?
}

async fn check_triage(shell: &WeakEntity<Shell>, cx: &mut AsyncWindowContext) -> Step {
	choose_first_row(shell, cx)?;
	settle(cx).await;
	let (key, rows, inbox) = shell
		.update_in(cx, |shell, _, cx| {
			let mail = shell.mail.as_ref()?.read(cx);
			Some((mail.list.key(0)?, mail.list.len(), mail.counts.total(None, Folder::Inbox)))
		})
		.map_err(|error| error.to_string())?
		.ok_or("no row to act on")?;
	press(cx, &["s"])?;
	let starred = |shell: &mut Shell, cx: &mut Context<Shell>| {
		let mail = shell.mail.as_ref()?.read(cx);
		mail.list.index_of(key).and_then(|index| mail.list.row(index)).map(|row| row.starred)
	};
	wait_for(shell, cx, "s starring the row", |shell, _, cx| starred(shell, cx).filter(|starred| *starred)).await?;
	press(cx, &["e"])?;
	let (_, gone_ms) = wait_for(shell, cx, "e taking the row out", |shell, _, cx| {
		let mail = shell.mail.as_ref()?.read(cx);
		(mail.list.index_of(key).is_none() && mail.list.len() == rows - 1).then_some(())
	})
	.await?;
	wait_for(shell, cx, "the engine taking it out of the Inbox", |shell, _, cx| {
		let mail = shell.mail.as_ref()?.read(cx);
		(mail.counts.total(None, Folder::Inbox) == inbox - 1 && mail.list.len() == rows - 1).then_some(())
	})
	.await?;
	press(cx, &["cmd-z"])?;
	wait_for(shell, cx, "⌘Z bringing it back", |shell, _, cx| {
		let mail = shell.mail.as_ref()?.read(cx);
		(mail.list.len() == rows && mail.counts.total(None, Folder::Inbox) == inbox).then_some(())
	})
	.await?;
	choose_first_row(shell, cx)?;
	settle(cx).await;
	press(cx, &["v"])?;
	let (choices, _) = wait_for(shell, cx, "v asking where to move it", |shell, _, cx| {
		let palette = shell.palette.as_ref()?.read(cx);
		Some(palette.listed().iter().map(|name| name.to_string()).collect::<Vec<_>>())
	})
	.await
	.map_err(|error| with_mail_state(error, shell, cx))?;
	if !choices.iter().any(|name| name == "Archive") {
		return Err(format!("Move to… offered {choices:?}"));
	}
	press(cx, &["escape"])?;
	wait_for(shell, cx, "Escape closing Move to…", |shell, _, _| shell.palette.is_none().then_some(())).await?;
	let asked = check_confirmation(shell, cx).await?;
	let moved = check_move_target(shell, cx).await?;
	let restarted = check_restart(shell, cx).await?;
	Ok(format!(
		"s starred it, e took it out ({gone_ms:.0} ms) and the engine archived it, ⌘Z brought it back, v offered {}; \
		 {asked}; {moved}; {restarted}",
		choices.join(", ")
	))
}

/// A failed step's error with what the mail view shows, to tell why a key did nothing.
fn with_mail_state(error: String, shell: &WeakEntity<Shell>, cx: &mut AsyncWindowContext) -> String {
	let state = shell
		.update_in(cx, |shell, window, cx| {
			let mail = shell.mail.as_ref()?.read(cx);
			let focus = gpui::Focusable::focus_handle(mail, cx);
			Some(format!(
				"list {:?}, {} rows, selected {:?}, target {:?}, {} move choices, asking {}, focus in mail {}, {:?}",
				mail.scope.list,
				mail.list.len(),
				mail.list.selected,
				mail.target().map(|(index, row)| (index, row.key, row.folder.clone())),
				mail.move_choices().len(),
				mail.is_asking(),
				focus.contains_focused(window, cx),
				crate::mail::state(cx),
			))
		})
		.ok()
		.flatten()
		.unwrap_or_else(|| "no mail view".into());
	format!("{error} ({state})")
}

/// The mail view's rows and whether it asks a question.
fn listed(shell: &mut Shell, cx: &mut Context<Shell>) -> Option<(usize, bool)> {
	let mail = shell.mail.as_ref()?.read(cx);
	Some((mail.list.len(), mail.is_asking()))
}

/// `#` moves to Trash and does nothing there; Delete Forever asks first, and Escape keeps the conversation.
async fn check_confirmation(shell: &WeakEntity<Shell>, cx: &mut AsyncWindowContext) -> Step {
	choose_first_row(shell, cx)?;
	settle(cx).await;
	let (rows, _) =
		shell.update_in(cx, |shell, _, cx| listed(shell, cx)).map_err(|e| e.to_string())?.ok_or("no mail")?;
	press(cx, &["#"])?;
	wait_for(shell, cx, "# moving the row to Trash", |shell, _, cx| {
		listed(shell, cx).filter(|(now, asking)| *now == rows - 1 && !asking)
	})
	.await?;
	press(cx, &["g", "x"])?;
	let (trash, _) = wait_for(shell, cx, "g x showing Trash", |shell, _, cx| {
		let mail = shell.mail.as_ref()?.read(cx);
		(mail.scope.list == ListKind::Folder(Folder::Trash) && !mail.list.is_empty()).then(|| mail.list.len())
	})
	.await?;
	choose_first_row(shell, cx)?;
	settle(cx).await;
	press(cx, &["#"])?;
	settle(cx).await;
	let after = shell.update_in(cx, |shell, _, cx| listed(shell, cx)).map_err(|e| e.to_string())?;
	if after != Some((trash, false)) {
		return Err(format!("# in Trash did something: {after:?} of {trash} rows"));
	}
	let forever = crate::commands::find("mail.delete_forever").ok_or("no Delete Forever")?;
	if !cx.update(|_, cx| forever.is_enabled(cx)).map_err(|e| e.to_string())? {
		return Err("Delete Forever is not offered in Trash".into());
	}
	cx.update(|_, cx| (forever.perform)(cx)).map_err(|e| e.to_string())?;
	wait_for(shell, cx, "Delete Forever asking first", |shell, _, cx| listed(shell, cx).filter(|(_, asking)| *asking))
		.await?;
	press(cx, &["e"])?;
	press(cx, &["escape"])?;
	wait_for(shell, cx, "Escape answering no", |shell, _, cx| {
		listed(shell, cx).filter(|(now, asking)| *now == trash && !asking)
	})
	.await?;
	press(cx, &["g", "i"])?;
	press(cx, &["cmd-z"])?;
	wait_for(shell, cx, "⌘Z bringing it back from Trash", |shell, _, cx| {
		let mail = shell.mail.as_ref()?.read(cx);
		(mail.scope.list == ListKind::Folder(Folder::Inbox) && mail.list.len() == rows).then_some(())
	})
	.await?;
	Ok("# moved it to Trash and did nothing there, Delete Forever asked and Escape kept it".into())
}

/// An engine started again knows nothing of what was done before it: Undo goes away rather than answer wrongly.
async fn check_restart(shell: &WeakEntity<Shell>, cx: &mut AsyncWindowContext) -> Step {
	choose_first_row(shell, cx)?;
	settle(cx).await;
	press(cx, &["s"])?;
	let can_undo = |cx: &mut Context<Shell>| crate::mail::state(cx).is_some_and(|state| state.can_undo);
	wait_for(shell, cx, "s leaving something to undo", |_, _, cx| can_undo(cx).then_some(())).await?;
	let engine = shell
		.update_in(cx, |shell, _, cx| {
			let mail = shell.mail.clone()?;
			let engine = mail.read(cx).commands();
			mail.update(cx, |mail, cx| mail.set_commands(std::sync::mpsc::channel().0, false, cx));
			Some(engine)
		})
		.map_err(|e| e.to_string())?
		.ok_or("no mail view")?;
	let undone = wait_for(shell, cx, "a new engine taking Undo away", |_, _, cx| (!can_undo(cx)).then_some(())).await;
	// With no engine to take it, a key changes nothing here and says why.
	let refused = match undone {
		Ok(_) => {
			let before = shell.update_in(cx, |shell, _, cx| listed(shell, cx)).map_err(|e| e.to_string())?;
			press(cx, &["e"])?;
			wait_for(shell, cx, "e saying the sync is starting again", |shell, _, cx| {
				let mail = shell.mail.as_ref()?.read(cx);
				(mail.toast_text()?.contains("starting again") && listed(shell, cx) == before).then_some(())
			})
			.await
		}
		Err(error) => Err(error),
	};
	shell
		.update_in(cx, |shell, _, cx| {
			if let Some(mail) = shell.mail.clone() {
				mail.update(cx, |mail, cx| mail.set_commands(engine, false, cx));
			}
		})
		.map_err(|e| e.to_string())?;
	refused?;
	press(cx, &["s"])?;
	Ok("a new engine took Undo away, and with none e changed nothing".into())
}

/// Move to… acts on the conversation its list was made for: when a menu item archives that one while the list is
/// open, choosing a folder moves nothing (never the next conversation, chosen meanwhile).
async fn check_move_target(shell: &WeakEntity<Shell>, cx: &mut AsyncWindowContext) -> Step {
	choose_first_row(shell, cx)?;
	settle(cx).await;
	let (rows, _) =
		shell.update_in(cx, |shell, _, cx| listed(shell, cx)).map_err(|e| e.to_string())?.ok_or("no mail")?;
	press(cx, &["v"])?;
	wait_for(shell, cx, "v opening Move to… again", |shell, _, _| shell.palette.is_some().then_some(()))
		.await
		.map_err(|error| with_mail_state(error, shell, cx))?;
	let archive = crate::commands::find("mail.archive").ok_or("no Archive")?;
	cx.update(|_, cx| (archive.perform)(cx)).map_err(|e| e.to_string())?;
	wait_for(shell, cx, "the menu's Archive taking the row out", |shell, _, cx| {
		listed(shell, cx).filter(|(now, _)| *now == rows - 1)
	})
	.await?;
	press(cx, &["enter"])?;
	wait_for(shell, cx, "the folder chosen for it moving nothing else", |shell, _, cx| {
		let mail = shell.mail.as_ref()?.read(cx);
		(shell.palette.is_none() && mail.toast_text()?.starts_with("Nothing moved") && mail.list.len() == rows - 1)
			.then_some(())
	})
	.await?;
	press(cx, &["cmd-z"])?;
	wait_for(shell, cx, "⌘Z bringing the archived one back", |shell, _, cx| {
		listed(shell, cx).filter(|(now, _)| *now == rows)
	})
	.await?;
	Ok("Move to… moved nothing once its conversation was archived from the menu".into())
}

/// Presses keys one after the other, as the keyboard would.
fn press(cx: &mut AsyncWindowContext, keys: &[&'static str]) -> Step {
	cx.update(|window, cx| -> Step {
		for key in keys {
			let keystroke = Keystroke::parse(key).map_err(|error| format!("{key}: {error:?}"))?;
			window.dispatch_keystroke(keystroke, cx);
		}
		Ok(String::new())
	})
	.unwrap_or_else(|error| Err(error.to_string()))
}

/// Types keys into the focused field, one after the other. A key the window could not take (no field has drawn
/// with the focus yet, so there is no input handler) is pressed again a frame later, for a second at most.
async fn type_keys(cx: &mut AsyncWindowContext, keys: &[&'static str]) -> Result<(), String> {
	for key in keys {
		let keystroke = Keystroke::parse(key).map_err(|error| format!("{key}: {error:?}"))?;
		let mut attempts = 0;
		loop {
			let taken =
				cx.update(|window, cx| window.dispatch_keystroke(keystroke.clone(), cx)).map_err(|e| e.to_string())?;
			if taken {
				break;
			}
			attempts += 1;
			if attempts > 60 {
				return Err(format!("{key} was not taken by the focused field"));
			}
			cx.background_executor().timer(Duration::from_millis(16)).await;
		}
	}
	Ok(())
}

/// Lets a frame or two be drawn: a field takes typed text once it has painted with the focus.
async fn settle(cx: &mut AsyncWindowContext) {
	cx.background_executor().timer(Duration::from_millis(150)).await;
}

async fn check_search(shell: &WeakEntity<Shell>, cx: &mut AsyncWindowContext) -> Step {
	press(cx, &["/"])?;
	wait_for(shell, cx, "/ focusing the search field", |shell, window, cx| {
		shell.mail.as_ref()?.read(cx).search_focused(window, cx).then_some(())
	})
	.await?;
	settle(cx).await;
	let read = |shell: &mut Shell, cx: &mut Context<Shell>| {
		let mail = shell.mail.as_ref().map(|mail| mail.read(cx));
		(mail.map(|mail| mail.search_text().to_string()), mail.and_then(|mail| mail.list.selected))
	};
	let (_, selected_before) = shell.update(cx, read).map_err(|error| error.to_string())?;
	type_keys(cx, &["j"]).await?;
	let (text, selected_after) = shell.update(cx, read).map_err(|error| error.to_string())?;
	if text.as_deref() != Some("j") || selected_after != selected_before {
		return Err(format!("j in the field: text {text:?}, selection {selected_before:?} → {selected_after:?}"));
	}
	type_keys(cx, &["backspace", "l", "a", "u", "n", "c", "h"]).await?;
	let (found, ms) = wait_for(shell, cx, "the search results", |shell, _, cx| {
		let mail = shell.mail.as_ref()?.read(cx);
		let first = mail.list.row(0)?;
		(mail.search_settled() && mail.search_text() == "launch" && first.subject.contains("launch plan"))
			.then(|| (mail.list.len(), first.subject.clone()))
	})
	.await?;
	press(cx, &["escape", "escape"])?;
	wait_for(shell, cx, "Escape clearing the search and returning to the list", |shell, window, cx| {
		let mail = shell.mail.as_ref()?.read(cx);
		(!mail.searching() && mail.search_text().is_empty() && !mail.search_focused(window, cx)).then_some(())
	})
	.await?;
	// Text an input method is composing is not searched; once it is committed, it is.
	let field = shell
		.update(cx, |shell, cx| shell.mail.as_ref().map(|mail| mail.read(cx).search_field()))
		.map_err(|error| error.to_string())?
		.ok_or("no mail view")?;
	field
		.update_in(cx, |field, window, cx| field.replace_and_mark_text_in_range(None, "kite", None, window, cx))
		.map_err(|error| error.to_string())?;
	settle(cx).await;
	let (text, searching) = shell
		.update(cx, |shell, cx| {
			shell.mail.as_ref().map(|mail| (mail.read(cx).search_text().to_string(), mail.read(cx).searching()))
		})
		.map_err(|error| error.to_string())?
		.ok_or("no mail view")?;
	if !text.is_empty() || searching {
		return Err(format!("marked text was searched: {text:?}"));
	}
	field.update_in(cx, |field, window, cx| field.unmark_text(window, cx)).map_err(|error| error.to_string())?;
	wait_for(shell, cx, "the committed text being searched", |shell, _, cx| {
		let mail = shell.mail.as_ref()?.read(cx);
		(mail.searching() && mail.search_text() == "kite").then_some(())
	})
	.await?;
	field
		.update_in(cx, |field, window, cx| field.replace_text_in_range(Some(0..4), "", window, cx))
		.map_err(|error| error.to_string())?;
	wait_for(shell, cx, "the emptied field ending the search", |shell, _, cx| {
		let mail = shell.mail.as_ref()?.read(cx);
		(!mail.searching() && mail.search_text().is_empty()).then_some(())
	})
	.await?;
	Ok(format!(
		"\"launch\" listed {} conversation(s), first \"{}\", after {ms:.0} ms; marked text waited for its commit",
		found.0, found.1
	))
}

async fn check_palette(shell: &WeakEntity<Shell>, cx: &mut AsyncWindowContext) -> Step {
	let key = crate::commands::find("view.command_palette").and_then(|command| command.key).ok_or("no key")?;
	press(cx, &[key])?;
	wait_for(shell, cx, "the palette opening", |shell, _, _| shell.palette.is_some().then_some(())).await?;
	settle(cx).await;
	type_keys(cx, &["i", "n", "b", "o", "x"]).await?;
	let (first, _) = wait_for(shell, cx, "the palette filtering", |shell, _, cx| {
		let palette = shell.palette.as_ref()?.read(cx);
		(palette.query(cx) == "inbox").then(|| palette.listed().first().map(|id| id.to_string()))
	})
	.await?;
	if first.as_deref() != Some("mail.go_inbox") {
		return Err(format!("\"inbox\" listed {first:?} first"));
	}
	press(cx, &["enter"])?;
	wait_for(shell, cx, "Return running Go to Inbox", |shell, _, cx| {
		let mail = shell.mail.as_ref()?.read(cx);
		(shell.palette.is_none() && mail.scope.list == ListKind::Folder(Folder::Inbox)).then_some(())
	})
	.await?;
	Ok(format!("{key} opened it, \"inbox\" listed Go to Inbox first, Return ran it"))
}

async fn check_view(shell: &WeakEntity<Shell>, cx: &mut AsyncWindowContext) -> Step {
	use crate::shortcuts::ShortcutsSheet;
	use kite_core::list_density::Density;

	press(cx, &["?"])?;
	wait_for(shell, cx, "? opening the shortcuts sheet", |shell, _, _| {
		shell.sheet_is::<ShortcutsSheet>().then_some(())
	})
	.await?;
	press(cx, &["escape"])?;
	wait_for(shell, cx, "Escape closing the shortcuts sheet", |shell, _, _| {
		(!shell.sheet_is::<ShortcutsSheet>()).then_some(())
	})
	.await?;
	// Another sheet (as Save to Drive's folder picker is) keeps what was half done in it: `?` does not replace it.
	wait_for(shell, cx, "another sheet opening", |shell, window, cx| {
		let sheet = gpui::AppContext::new(cx, |_| OtherSheet);
		shell.show_sheet(sheet, window, cx);
		Some(())
	})
	.await?;
	press(cx, &["?"])?;
	let kept = cx
		.update(|_, cx| shell.upgrade().map(|shell| shell.read(cx).sheet_is::<OtherSheet>()))
		.map_err(|error| error.to_string())?;
	wait_for(shell, cx, "the other sheet closing", |shell, window, cx| {
		shell.close_sheet(window, cx);
		Some(())
	})
	.await?;
	if kept != Some(true) {
		return Err("? replaced another sheet with the shortcuts sheet".into());
	}
	perform(cx, "view.density_compact")?;
	wait_for(shell, cx, "Density: Compact", |_, _, cx| (crate::mail::density(cx) == Density::Compact).then_some(()))
		.await?;
	perform(cx, "view.density_default")?;
	wait_for(shell, cx, "Density: Default", |_, _, cx| (crate::mail::density(cx) == Density::Default).then_some(()))
		.await?;
	Ok("? opened the shortcuts sheet and Escape closed it, ? kept another sheet; the density went to Compact and back"
		.into())
}

/// A sheet of the smoke run's own, standing for any sheet that is not the shortcuts sheet.
struct OtherSheet;

impl gpui::EventEmitter<crate::shell::SheetClosed> for OtherSheet {}

impl gpui::Render for OtherSheet {
	fn render(&mut self, _: &mut Window, _: &mut Context<Self>) -> impl gpui::IntoElement {
		gpui::div()
	}
}

/// The queries the search benchmark types, a keystroke at a time: kite-bench-core's, then some with operators.
const BENCH_QUERIES: [&str; 8] = [
	"invoice",
	"kite launch",
	"meeting notes",
	"refund",
	"rotterdam shipment",
	"from:anna invoice",
	"is:unread refund",
	"subject:launch",
];
/// The pause between two keystrokes of the search benchmark: a quick typist's.
const KEYSTROKE_GAP: Duration = Duration::from_millis(150);
/// How often the search benchmark opens the palette and types into it, after the queries.
const PALETTE_OPENS: usize = 10;
/// How often it then opens the Agenda, and the keys it presses there each time (PLAN.md 7.6: each period drawn
/// within two frames at 120 Hz).
const CALENDAR_OPENS: usize = 5;
const CALENDAR_KEYS: [&str; 12] = ["j", "j", "k", "right", "left", "m", "j", "k", "d", "j", "t", "w"];
/// How often it then stars the chosen conversation and takes the star off, archives it and takes that back
/// (`mail_action`, from the key to the frame with the row changed or gone).
const TRIAGE_ROUNDS: usize = 10;
const TRIAGE_KEYS: [&str; 4] = ["s", "s", "e", "cmd-z"];
/// How often it then opens Drive, and the columns it sorts the seeded folder of 10,000 items by each time (PLAN.md
/// 7.6: each sort drawn within two frames at 120 Hz).
const DRIVE_OPENS: usize = 5;
/// How often the composer benchmark opens a composer, and what it types into each.
const COMPOSER_OPENS: usize = 5;
const COMPOSER_TEXT: &str = "Kite types well";
/// What `kite-seed` puts in Drive (`kite_bench::drive`): the folder of 10,000 items and the downloaded file.
const FOLDER_ID: &str = "drv_bench_archive";
const FOLDER_ITEMS: usize = 10_000;
const QUICK_LOOK_ID: &str = "drv_bench_notes";
/// How long the benchmark waits for the Quick Look panel.
const QUICK_LOOK_WAIT: Duration = Duration::from_secs(3);
const DRIVE_SORT_KEYS: [&str; 5] =
	["ctrl-alt-cmd-2", "ctrl-alt-cmd-3", "ctrl-alt-cmd-4", "ctrl-alt-cmd-1", "ctrl-alt-cmd-1"];

/// `KITE_BENCH_SEARCH=1` (`scripts/bench.sh --search`): once the first rows are listed, types each of
/// [`BENCH_QUERIES`] into the search field as a person would, so every keystroke records `search_keystroke` (from
/// the key to the frame that shows its results), clears the field between queries, then opens the command palette
/// [`PALETTE_OPENS`] times and types two letters into it (`palette_open`, `palette_filter`), then opens the Agenda
/// on the seeded calendar [`CALENDAR_OPENS`] times (`calendar_open`), moves through its periods with its keys
/// (`calendar_period`), makes an event with `c` (`calendar_editor_open`, `calendar_write`), acts on the Inbox's
/// first conversation [`TRIAGE_ROUNDS`] times with [`TRIAGE_KEYS`] (`mail_action`), then opens Drive
/// [`DRIVE_OPENS`] times (`drive_open`), its folder of 10,000 items (`drive_folder`), sorts it by each column
/// (`drive_sort_frame`) and shows a downloaded file with Quick Look (`drive_quick_look`), then opens a composer
/// [`COMPOSER_OPENS`] times and types into it (`composer_open`, `composer_keystroke`), and quits.
pub fn bench_search(window: &mut Window, cx: &mut Context<Shell>) {
	cx.spawn_in(window, async move |shell, cx| {
		let outcome = run_search_bench(&shell, cx).await;
		if let Err(error) = &outcome {
			eprintln!("[kite] search benchmark: {error}");
		}
		cx.update(|_, cx| cx.quit()).ok();
		if outcome.is_err() {
			std::process::exit(1);
		}
	})
	.detach();
}

async fn run_search_bench(shell: &WeakEntity<Shell>, cx: &mut AsyncWindowContext) -> Result<(), String> {
	wait_for(shell, cx, "the first rows", |shell, _, cx| {
		let mail = shell.mail.as_ref()?.read(cx);
		(!mail.list.is_empty()).then_some(())
	})
	.await?;
	// Straight into the field: at launch the focus may not be in the mail view yet, so `/` (which the smoke run
	// checks) could go nowhere.
	shell
		.update_in(cx, |shell, window, cx| {
			if let Some(mail) = shell.mail.clone() {
				mail.update(cx, |mail, cx| mail.focus_search(window, cx));
			}
		})
		.map_err(|error| error.to_string())?;
	wait_for(shell, cx, "the search field taking the focus", |shell, window, cx| {
		shell.mail.as_ref()?.read(cx).search_focused(window, cx).then_some(())
	})
	.await?;
	settle(cx).await;
	for query in BENCH_QUERIES {
		for (index, character) in query.char_indices() {
			let key = if character == ' ' { "space" } else { &query[index..index + character.len_utf8()] };
			type_keys(cx, &[key]).await.map_err(|error| format!("typing \"{query}\": {error}"))?;
			cx.background_executor().timer(KEYSTROKE_GAP).await;
		}
		let what = format!("the results of \"{query}\"");
		wait_for(shell, cx, &what, |shell, _, cx| {
			let mail = shell.mail.as_ref()?.read(cx);
			// The answer for the whole query, not one for a shorter part still listed.
			(mail.search_settled() && mail.search_text() == query).then_some(())
		})
		.await?;
		type_keys(cx, &["cmd-backspace"]).await?;
		wait_for(shell, cx, "the field emptying", |shell, _, cx| {
			let mail = shell.mail.as_ref()?.read(cx);
			(!mail.searching() && mail.search_text().is_empty()).then_some(())
		})
		.await?;
		cx.background_executor().timer(KEYSTROKE_GAP).await;
	}
	// The palette, opened as often: its first frame (palette_open) and each filtering keystroke's (palette_filter),
	// which a Mac holds to one frame at 120 Hz.
	let palette =
		crate::commands::find("view.command_palette").and_then(|command| command.key).ok_or("no palette key")?;
	for _ in 0..PALETTE_OPENS {
		press(cx, &[palette])?;
		wait_for(shell, cx, "the palette opening", |shell, _, _| shell.palette.is_some().then_some(())).await?;
		settle(cx).await;
		for key in ["g", "o"] {
			type_keys(cx, &[key]).await.map_err(|error| format!("typing into the palette: {error}"))?;
			cx.background_executor().timer(KEYSTROKE_GAP).await;
		}
		wait_for(shell, cx, "the palette filtering", |shell, _, cx| {
			(shell.palette.as_ref()?.read(cx).query(cx) == "go").then_some(())
		})
		.await?;
		press(cx, &["escape"])?;
		wait_for(shell, cx, "Escape closing the palette", |shell, _, _| shell.palette.is_none().then_some(())).await?;
		cx.background_executor().timer(KEYSTROKE_GAP).await;
	}
	run_calendar_bench(shell, cx).await?;
	run_triage_bench(shell, cx).await?;
	run_drive_bench(shell, cx).await?;
	run_compose_bench(shell, cx).await
}

/// The composer's part: New Message [`COMPOSER_OPENS`] times (`composer_open`), each time typing
/// [`COMPOSER_TEXT`] into its editor one key at a time as the keyboard does (`composer_keystroke`, measured in the
/// page), then Delete Draft. Without the editor (not macOS) only the opening is measured.
async fn run_compose_bench(shell: &WeakEntity<Shell>, cx: &mut AsyncWindowContext) -> Result<(), String> {
	// New Message is a mail command: the Drive part before this one leaves Drive on screen.
	shell
		.update_in(cx, |shell, window, cx| shell.set_section(crate::shell::Section::Mail, window, cx))
		.map_err(|e| e.to_string())?;
	wait_for(shell, cx, "the mail view", |_, _, cx| {
		crate::mail::state(cx).filter(|state| !state.confirming).map(|_| ())
	})
	.await?;
	settle(cx).await;
	for round in 1..=COMPOSER_OPENS {
		perform(cx, "mail.new_message").map_err(|error| format!("round {round}: {error}"))?;
		let (composer, _) = opened_composer(shell, cx, 0).await.map_err(|error| format!("round {round}: {error}"))?;
		if cfg!(target_os = "macos") {
			let window =
				cx.update(|_, cx| composer.read(cx).window_handle()).ok().flatten().ok_or("no composer window")?;
			cx.update(|_, cx| {
				window
					.update(cx, |_, window, cx| composer.update(cx, |composer, cx| composer.focus_body(window, cx)))
					.ok();
			})
			.ok();
			settle(cx).await;
			for character in COMPOSER_TEXT.chars() {
				let sent = cx
					.update(|_, cx| composer.read(cx).type_into_body(&character.to_string()))
					.map_err(|e| e.to_string())?;
				if !sent {
					return Err(format!("round {round}: the editor is in no window"));
				}
				cx.background_executor().timer(KEYSTROKE_GAP).await;
			}
			// What was typed reached the draft: else the keys measured nothing.
			wait_for(shell, cx, "the typed text reaching the draft", |_, _, cx| {
				composer.read(cx).body_text().contains(COMPOSER_TEXT).then_some(())
			})
			.await
			.map_err(|error| format!("round {round}: {error}"))?;
		}
		cx.update(|_, cx| composer.update(cx, |composer, cx| composer.delete_draft(cx))).map_err(|e| e.to_string())?;
		wait_for(shell, cx, "the composer closing", |_, _, cx| {
			crate::composer::open_composers(cx).is_empty().then_some(())
		})
		.await?;
		cx.background_executor().timer(KEYSTROKE_GAP).await;
	}
	Ok(())
}

/// The triage part: no engine runs, so each action stays in the view alone, which is what `mail_action` measures
/// (the engine's half is `mail_action_apply`, in kite-bench-core).
async fn run_triage_bench(shell: &WeakEntity<Shell>, cx: &mut AsyncWindowContext) -> Result<(), String> {
	for round in 1..=TRIAGE_ROUNDS {
		// The same conversation each round: Archive chooses the next one, and Undo leaves the choice there.
		choose_first_row(shell, cx)?;
		settle(cx).await;
		let (rows, _) =
			shell.update_in(cx, |shell, _, cx| listed(shell, cx)).map_err(|e| e.to_string())?.ok_or("no mail")?;
		for key in TRIAGE_KEYS {
			press(cx, &[key])?;
			// Each action measured is one made: the row is gone after `e`, back after ⌘Z.
			let expected = match key {
				"e" => Some(rows - 1),
				"cmd-z" => Some(rows),
				_ => None,
			};
			if let Some(expected) = expected {
				wait_for(shell, cx, "the triage benchmark's action", |shell, _, cx| {
					listed(shell, cx).filter(|(now, _)| *now == expected)
				})
				.await
				.map_err(|error| format!("round {round}, {key}: {error}"))?;
			}
			cx.background_executor().timer(KEYSTROKE_GAP).await;
		}
	}
	// A window that is not visible (a CI VM's) draws only on input: one more key lets the last action's frame draw.
	press(cx, &["j"])?;
	settle(cx).await;
	Ok(())
}

/// The Agenda's part: opened straight from the shell (the seeded account has no session naming it, so the rail does
/// not list it, and no engine runs: it opens from the cache), its period moved with its keys, an event made with the
/// editor, then mail again, [`CALENDAR_OPENS`] times.
async fn run_calendar_bench(shell: &WeakEntity<Shell>, cx: &mut AsyncWindowContext) -> Result<(), String> {
	let name = kite_core::calendar::NAME;
	for _ in 0..CALENDAR_OPENS {
		shell.update_in(cx, |shell, window, cx| shell.show_module(name, window, cx)).map_err(|e| e.to_string())?;
		wait_for(shell, cx, "the Agenda laying out its period", |_, _, cx| {
			crate::calendar_view::state(cx).filter(|state| state.ready).map(|_| ())
		})
		.await
		.map_err(|error| calendar_failure(error, shell, cx))?;
		settle(cx).await;
		for key in CALENDAR_KEYS {
			press(cx, &[key])?;
			cx.background_executor().timer(KEYSTROKE_GAP).await;
		}
		wait_for(shell, cx, "the Agenda's last period", |_, _, cx| {
			crate::calendar_view::state(cx).filter(|state| state.ready).map(|_| ())
		})
		.await
		.map_err(|error| calendar_failure(error, shell, cx))?;
		// A new event: the editor's first frame (calendar_editor_open), a title, ↩, and the frame that shows it
		// (calendar_write). No engine runs, so it stays in the view alone, gone at the next read.
		press(cx, &["c"])?;
		wait_for(shell, cx, "the editor opening", |_, _, cx| {
			crate::calendar_view::state(cx).filter(|state| state.editing).map(|_| ())
		})
		.await
		.map_err(|error| calendar_failure(error, shell, cx))?;
		settle(cx).await;
		for key in ["b", "e", "n", "c", "h"] {
			type_keys(cx, &[key]).await.map_err(|error| format!("typing a title: {error}"))?;
		}
		press(cx, &["enter"])?;
		wait_for(shell, cx, "the editor saving", |_, _, cx| {
			crate::calendar_view::state(cx).filter(|state| !state.editing && state.can_undo).map(|_| ())
		})
		.await
		.map_err(|error| calendar_failure(error, shell, cx))?;
		settle(cx).await;
		shell
			.update_in(cx, |shell, window, cx| shell.set_section(crate::shell::Section::Mail, window, cx))
			.map_err(|e| e.to_string())?;
		cx.background_executor().timer(KEYSTROKE_GAP).await;
	}
	Ok(())
}

/// Drive's part, from the cache as the Agenda's: My Drive, then the seeded folder of 10,000 items with `⌘↓`, sorted
/// by every column, back up with `⌘↑`, and the seeded downloaded file with Quick Look (Space, then Escape), then mail
/// again, [`DRIVE_OPENS`] times.
async fn run_drive_bench(shell: &WeakEntity<Shell>, cx: &mut AsyncWindowContext) -> Result<(), String> {
	let name = kite_core::drive::NAME;
	let drive_state = |cx: &App| crate::drive_view::state(cx);
	let mut quick_look = true;
	let mut looked = 0;
	for _ in 0..DRIVE_OPENS {
		shell.update_in(cx, |shell, window, cx| shell.show_module(name, window, cx)).map_err(|e| e.to_string())?;
		wait_for(shell, cx, "Drive listing My Drive", |_, _, cx| {
			drive_state(cx).filter(|state| state.ready && !state.in_folder && state.rows > 0).map(|_| ())
		})
		.await
		.map_err(|error| drive_failure(error, shell, cx))?;
		settle(cx).await;
		choose(shell, cx, FOLDER_ID).await?;
		press(cx, &["cmd-down"])?;
		wait_for(shell, cx, "Drive listing the folder", |_, _, cx| {
			drive_state(cx).filter(|state| state.ready && state.in_folder && state.rows == FOLDER_ITEMS).map(|_| ())
		})
		.await
		.map_err(|error| drive_failure(error, shell, cx))?;
		settle(cx).await;
		for key in DRIVE_SORT_KEYS {
			press(cx, &[key])?;
			cx.background_executor().timer(KEYSTROKE_GAP).await;
		}
		press(cx, &["cmd-up"])?;
		wait_for(shell, cx, "Drive back in My Drive", |_, _, cx| {
			drive_state(cx).filter(|state| state.ready && !state.in_folder).map(|_| ())
		})
		.await
		.map_err(|error| drive_failure(error, shell, cx))?;
		choose(shell, cx, QUICK_LOOK_ID).await?;
		wait_for(shell, cx, "the downloaded file being chosen", |_, _, cx| {
			drive_state(cx).filter(|state| state.cached).map(|_| ())
		})
		.await
		.map_err(|error| drive_failure(error, shell, cx))?;
		if quick_look {
			quick_look = look(shell, cx, looked).await?;
			looked += usize::from(quick_look);
		}
		press(cx, &["escape"])?;
		shell
			.update_in(cx, |shell, window, cx| shell.set_section(crate::shell::Section::Mail, window, cx))
			.map_err(|e| e.to_string())?;
		cx.background_executor().timer(KEYSTROKE_GAP).await;
	}
	Ok(())
}

/// Space on the chosen downloaded file, then waits for the Quick Look panel. A panel hides while its app is not the
/// active one, so where the window is not active (CI's VM: `window_key=0`) a panel that does not show is said and the
/// remaining runs skip it (false). On an active window it fails the run, unless it showed in `looked` runs before:
/// CI's VM has opened it there and then lost its controller on a later run, which only a Mac can tell apart from a
/// fault, so that is said with what the panel was like (and `drive_quick_look` keeps the runs that showed it).
async fn look(shell: &WeakEntity<Shell>, cx: &mut AsyncWindowContext, looked: usize) -> Result<bool, String> {
	cx.update(|_, cx| cx.activate(true)).map_err(|e| e.to_string())?;
	press(cx, &["space"])?;
	let started = Instant::now();
	while started.elapsed() < QUICK_LOOK_WAIT {
		// Drive having asked for the panel is not enough: it has to be on screen.
		let shown = cx.update(|_, cx| {
			crate::drive_view::state(cx).is_some_and(|state| state.quick_look)
				&& cx.global::<AppState>().platform.quick_look_visible()
		});
		if shown.unwrap_or(false) {
			cx.background_executor().timer(KEYSTROKE_GAP).await;
			return Ok(true);
		}
		cx.background_executor().timer(Duration::from_millis(20)).await;
	}
	let active = cx.update(|window, _| window.is_window_active()).unwrap_or(false);
	if active && looked == 0 {
		return Err(drive_failure("Quick Look showing the file did not happen".into(), shell, cx));
	}
	let why = if active {
		format!("after it showed {looked} time(s), so drive_quick_look keeps those")
	} else {
		"with the window not active, so drive_quick_look is not measured here".into()
	};
	eprintln!(
		"[kite] search benchmark: Quick Look did not show {why} ({})",
		cx.update(|_, cx| crate::drive_view::diagnostics(cx)).unwrap_or_default()
	);
	Ok(false)
}

/// Chooses a seeded item in Drive's list, once it is listed.
async fn choose(shell: &WeakEntity<Shell>, cx: &mut AsyncWindowContext, id: &'static str) -> Result<(), String> {
	wait_for(shell, cx, &format!("Drive choosing {id}"), |_, _, cx| crate::drive_view::choose(cx, id).then_some(()))
		.await
		.map(|_| ())
		.map_err(|error| drive_failure(error, shell, cx))
}

/// A failed Drive step, with what Drive showed.
fn drive_failure(error: String, shell: &WeakEntity<Shell>, cx: &mut AsyncWindowContext) -> String {
	let seen = shell
		.update_in(cx, |shell, _, cx| {
			format!(
				"section {:?}, Drive {:?}, {}",
				shell.section,
				crate::drive_view::state(cx),
				crate::drive_view::diagnostics(cx)
			)
		})
		.unwrap_or_default();
	format!("{error} ({seen})")
}

/// A failed Agenda step, with what the Agenda showed and which section was on screen.
fn calendar_failure(error: String, shell: &WeakEntity<Shell>, cx: &mut AsyncWindowContext) -> String {
	let seen = shell
		.update_in(cx, |shell, _, cx| {
			format!(
				"section {:?}, shell drawn {} times, Agenda {:?}, {}",
				shell.section,
				shell.frames,
				crate::calendar_view::state(cx),
				crate::calendar_view::diagnostics(cx)
			)
		})
		.unwrap_or_default();
	format!("{error} ({seen})")
}

/// "Switch Light and Dark" is bound to ⇧⌘L by the registry: pressing it must flip the theme, and pressing it again
/// must flip it back.
fn check_keys(window: &mut Window, cx: &mut App) -> Step {
	let key = crate::commands::find("view.toggle_appearance").and_then(|command| command.key).ok_or("no key")?;
	let keystroke = Keystroke::parse(key).map_err(|error| format!("{key} does not parse: {error:?}"))?;
	let before = theme(window, cx).appearance;
	if !window.dispatch_keystroke(keystroke.clone(), cx) {
		return Err(format!("{key} was not handled"));
	}
	let flipped = theme(window, cx).appearance;
	window.dispatch_keystroke(keystroke, cx);
	let back = theme(window, cx).appearance;
	if flipped != before && back == before {
		Ok(format!("{key} switched {before:?} to {flipped:?} and back"))
	} else {
		Err(format!("{key} left the theme {before:?} → {flipped:?} → {back:?}"))
	}
}

fn finish(shell: &mut Shell, cx: &mut Context<Shell>) {
	let Some(smoke) = shell.smoke.as_ref() else { return };
	let log: std::rc::Rc<TimingLog> = cx.global::<AppState>().log.clone();
	let mut failed = false;
	for (step, result) in &smoke.results {
		match result {
			Ok(detail) => println!("[kite] smoke {step}: ok ({detail})"),
			Err(detail) => {
				failed = true;
				println!("[kite] smoke {step}: FAILED ({detail})");
			}
		}
	}
	log.record_name("smoke", if failed { 0.0 } else { 1.0 }, &format!("steps={}", smoke.results.len()));
	let _ = std::fs::remove_dir_all(std::env::temp_dir().join(format!("kite-smoke-{}", std::process::id())));
	std::process::exit(i32::from(failed));
}
