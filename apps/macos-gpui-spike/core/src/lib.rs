//! The UI-free half of the Kite GPUI spike: the local store (rusqlite, bundled SQLite with FTS5), the synthetic
//! mail generator (the Swift spike's rules and seed), the reader's plain-text rendering of stored HTML, the timing
//! log and the results table. Everything here builds and runs on Linux too, which is how the database and search
//! numbers are measured without a Mac.

pub mod corpus;
pub mod dates;
pub mod generator;
pub mod html_bodies;
pub mod machine;
pub mod models;
pub mod paths;
pub mod random;
pub mod reader_text;
pub mod results;
pub mod schema;
pub mod store;
pub mod thread_html;
pub mod timing;
