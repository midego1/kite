//! The UI-free core of the Kite macOS app (docs/macos-app/PLAN.md, section 5.1). The UI reads only from the local
//! store; in later phases a sync engine writes to it in the background. Everything here builds and tests on Linux,
//! which is how CI's first layer runs it.
//!
//! Phase 1 holds what the spike proved: the store (rusqlite, bundled SQLite with FTS5), its schema with numbered
//! migrations, the reader's plain-text rendering and its HTML document, and the metrics log every budget is measured
//! with.

pub mod dates;
pub mod html;
pub mod machine;
pub mod models;
pub mod paths;
pub mod reader_text;
pub mod schema;
pub mod store;
pub mod thread_html;
pub mod timing;
