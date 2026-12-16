//! The UI-free core of the Kite macOS app (docs/macos-app/PLAN.md, section 5.1). The UI reads only from the local
//! store; in later phases a sync engine writes to it in the background. Everything here builds and tests on Linux,
//! which is how CI's first layer runs it.
//!
//! Phase 1 holds what the spike proved: the store (rusqlite, bundled SQLite with FTS5), its schema with numbered
//! migrations, the reader's plain-text rendering and its HTML document, and the metrics log every budget is measured
//! with. Phase 2 adds signing in (`oauth`, `account`, `signin`), the HTTP and JMAP clients (`http`, `jmap`), the sync engine
//! (`sync`) with its outbox, the reader's image inlining (`images`), and `example`, the module of PLAN.md 7.7 that
//! shows the Agenda and Drive tracks the hooks a module syncs through.

pub mod account;
pub mod calendar;
pub mod compose;
pub mod dates;
pub mod demo;
pub mod drive;
pub mod example;
pub mod html;
pub mod http;
pub mod images;
pub mod jmap;
pub mod list_density;
pub mod log_file;
pub mod machine;
pub mod models;
pub mod new_mail;
pub mod oauth;
pub mod outbox;
pub mod paths;
pub mod reader_text;
pub mod realtime;
pub mod schema;
pub mod search;
pub mod sender_warning;
pub mod signin;
pub mod store;
pub mod sync;
pub mod thread_html;
pub mod timing;
pub mod update_channel;
