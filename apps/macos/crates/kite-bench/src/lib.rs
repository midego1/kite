//! The benchmark tools of the Kite macOS app (docs/macos-app/PLAN.md, section 4.2), from the GPUI spike:
//!
//! - `kite-seed`: the spikes' synthetic mail (the same seed and generator, so the fingerprint stays the same).
//! - `kite-bench-core`: the headless benchmark (database open, thread data, list switches, search), which runs on
//!   Linux too and fails on a query budget with `--enforce`.
//! - `kite-report`: the results table from `timings.csv`, and the comparison of two runs that fails on a regression.

pub mod compare;
pub mod corpus;
pub mod generator;
pub mod html_bodies;
pub mod random;
pub mod results;
