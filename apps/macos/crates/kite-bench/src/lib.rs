//! The benchmark tools of the Kite macOS app (docs/macos-app/PLAN.md, section 4.2), from the GPUI spike:
//!
//! - `kite-seed`: the spikes' synthetic mail (the same seed and generator, so the fingerprint stays the same), and
//!   a calendar of 5,000 events for the Agenda's budgets (`calendar`) and a Drive of 10,000 items (`drive`).
//! - `kite-bench-core`: the headless benchmark (database open, thread data, list switches, search), which runs on
//!   Linux too and fails on a query budget with `--enforce`; with the Agenda's expansion and delta, and Drive's
//!   sort, its changes laid over a folder and the memory of an upload (`upload_memory`), and new mail from the
//!   realtime word to the Inbox on screen (`mail_remote`).
//! - `kite-report`: the results table from `timings.csv`, and the comparison of two runs that fails on a regression.

pub mod calendar;
pub mod compare;
pub mod corpus;
pub mod drive;
pub mod generator;
pub mod html_bodies;
pub mod mail_remote;
pub mod random;
pub mod remote;
pub mod results;
pub mod upload_memory;
