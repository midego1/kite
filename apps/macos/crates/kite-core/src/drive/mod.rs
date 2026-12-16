//! Drive (PLAN.md 7.3, D1: browsing): a fast browser over Kite's Drive with a cache, not a mirror (decision 17: no
//! File Provider).
//!
//! - [`Item`]: one row of `GET /api/drive/items` (B10), and [`Place`]: what a list shows (a view or a folder).
//! - [`store`]: the tables of migration 6 (the items, which place lists which, downloaded files), what the view reads.
//! - [`sync`]: the sync task, which revalidates the place on screen with `If-None-Match` (a 304 costs no listing).
//! - [`sort`]: the local sort by name, owner, date or size (the server sorts only by date).
//! - [`download`]: a file's bytes into the account's cache folder, resumed with `Range`.

pub mod api;
pub mod download;
pub mod edit;
pub mod risk;
pub mod save;
pub mod sort;
pub mod store;
pub mod sync;
pub mod upload;

use chrono::DateTime;
use serde_json::Value;

/// The module's name: its sync task, its section, its commands' prefix.
pub const NAME: &str = "drive";
/// The session names Drive in `urn:kite:app` when the grant has `drive:read` and the module is on for the person.
pub const CAPABILITY: &str = "urn:kite:app#drive";
/// The scope that reads it.
pub const READ_SCOPE: &str = "drive:read";
pub const SCOPE_PREFIX: &str = "drive:";
pub const ITEMS_PATH: &str = "/api/drive/items";

/// The four views of the web's Drive.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum View {
	/// My Drive: the top level of the person's own files.
	Mine,
	/// Their files, newest first, from every folder.
	Recent,
	/// What others shared with them.
	Shared,
	/// Their trash.
	Trash,
}

impl View {
	pub const ALL: [View; 4] = [View::Mine, View::Recent, View::Shared, View::Trash];

	/// The server's name (`view=`), also the place's key.
	pub fn key(self) -> &'static str {
		match self {
			View::Mine => "my",
			View::Recent => "recent",
			View::Shared => "shared",
			View::Trash => "trash",
		}
	}

	pub fn title(self) -> &'static str {
		match self {
			View::Mine => "My Drive",
			View::Recent => "Recent",
			View::Shared => "Shared with Me",
			View::Trash => "Trash",
		}
	}

	/// Where the web shows it.
	pub fn browser_path(self) -> &'static str {
		match self {
			View::Mine => "/drive",
			View::Recent => "/drive/recent",
			View::Shared => "/drive/shared",
			View::Trash => "/drive/trash",
		}
	}
}

/// What a list shows: a view, a folder (of the person's or shared with them), or what the server found for a search.
#[derive(Clone, Debug, PartialEq, Eq, Hash)]
pub enum Place {
	View(View),
	Folder(String),
	Search,
}

impl Place {
	/// Its key in `drive_listing`.
	pub fn key(&self) -> String {
		match self {
			Place::View(view) => view.key().to_string(),
			Place::Folder(id) => format!("folder:{id}"),
			Place::Search => "search".to_string(),
		}
	}

	pub fn parse(key: &str) -> Option<Place> {
		if let Some(id) = key.strip_prefix("folder:") {
			return (!id.is_empty()).then(|| Place::Folder(id.to_string()));
		}
		if key == "search" {
			return Some(Place::Search);
		}
		View::ALL.into_iter().find(|view| view.key() == key).map(Place::View)
	}

	/// The query of one page of it (`limit` rows, after `cursor`). A search is asked of My Drive, as the web asks.
	pub fn query(&self, cursor: Option<&str>, limit: usize, search: Option<&str>) -> String {
		let mut query = url::form_urlencoded::Serializer::new(String::new());
		match self {
			Place::View(view) => {
				query.append_pair("view", view.key());
			}
			Place::Folder(id) => {
				query.append_pair("view", "my").append_pair("parent", id);
			}
			Place::Search => {
				query.append_pair("view", "my").append_pair("q", search.unwrap_or_default());
			}
		}
		query.append_pair("limit", &limit.to_string());
		if let Some(cursor) = cursor {
			query.append_pair("cursor", cursor);
		}
		format!("{ITEMS_PATH}?{}", query.finish())
	}
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Kind {
	File,
	Folder,
}

/// One item as the lists send it (`toDriveItemDto`). Times are Unix milliseconds.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Item {
	pub id: String,
	pub kind: Kind,
	pub name: String,
	/// The name lowercased, for sorting and the local search.
	pub name_folded: String,
	pub size: i64,
	pub content_type: String,
	pub parent_id: Option<String>,
	pub owner_id: String,
	/// The owner's name, or their address when they have none.
	pub owner_name: String,
	/// The viewer's role: `owner`, `edit` or `view`.
	pub role: String,
	/// It has a share or a live public link.
	pub shared: bool,
	pub trashed_at: Option<i64>,
	pub updated_at: i64,
}

impl Item {
	/// Reads a row of the server's. None without an id, a known kind or a readable `updatedAt`.
	pub fn from_server(row: &Value) -> Option<Item> {
		let text = |name: &str| row.get(name).and_then(Value::as_str).unwrap_or_default().to_string();
		let kind = match row.get("kind")?.as_str()? {
			"file" => Kind::File,
			"folder" => Kind::Folder,
			_ => return None,
		};
		let name = text("name");
		Some(Item {
			id: row.get("id")?.as_str().filter(|id| !id.is_empty())?.to_string(),
			kind,
			name_folded: name.to_lowercase(),
			name,
			size: row.get("size").and_then(Value::as_i64).unwrap_or(0).max(0),
			content_type: text("contentType"),
			parent_id: row.get("parentId").and_then(Value::as_str).map(str::to_string),
			owner_id: text("ownerId"),
			owner_name: text("ownerName"),
			role: row.get("role").and_then(Value::as_str).unwrap_or("view").to_string(),
			shared: row.get("shared").and_then(Value::as_bool).unwrap_or(false),
			trashed_at: row.get("trashedAt").and_then(Value::as_str).and_then(parse_instant),
			updated_at: parse_instant(row.get("updatedAt")?.as_str()?)?,
		})
	}

	pub fn is_folder(&self) -> bool {
		self.kind == Kind::Folder
	}

	/// The ETag the server gives this file's bytes (`driveEtag`: id, `updatedAt` in milliseconds and the size, both
	/// in base 36). A file downloaded under the same tag is still what the server has.
	pub fn etag(&self) -> String {
		format!("\"{}-{}-{}\"", self.id, base36(self.updated_at.max(0) as u64), base36(self.size.max(0) as u64))
	}

	/// Where the web opens it: a folder's page, or the file's folder.
	pub fn browser_path(&self) -> String {
		let encode = |id: &str| url::form_urlencoded::byte_serialize(id.as_bytes()).collect::<String>();
		match (&self.kind, &self.parent_id) {
			(Kind::Folder, _) => format!("/drive/f/{}", encode(&self.id)),
			(Kind::File, Some(parent)) if self.trashed_at.is_none() => format!("/drive/f/{}", encode(parent)),
			(Kind::File, _) if self.trashed_at.is_some() => "/drive/trash".to_string(),
			(Kind::File, _) => "/drive".to_string(),
		}
	}
}

/// One step of a folder's breadcrumb.
#[derive(Clone, Debug, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
pub struct Crumb {
	pub id: String,
	pub name: String,
}

/// The crumbs a folder listing sends (`path`).
pub fn parse_crumbs(value: &Value) -> Vec<Crumb> {
	value
		.as_array()
		.map(|crumbs| {
			crumbs
				.iter()
				.filter_map(|crumb| {
					Some(Crumb {
						id: crumb.get("id")?.as_str()?.to_string(),
						name: crumb.get("name").and_then(Value::as_str).unwrap_or_default().to_string(),
					})
				})
				.collect()
		})
		.unwrap_or_default()
}

/// The usage a listing reports: bytes used, and the limit (None for no limit).
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
pub struct Usage {
	pub used: i64,
	pub limit: Option<i64>,
}

impl Usage {
	pub fn parse(value: &Value) -> Option<Usage> {
		Some(Usage { used: value.get("used")?.as_i64()?, limit: value.get("limit").and_then(Value::as_i64) })
	}
}

/// Unix milliseconds of an ISO date.
pub fn parse_instant(text: &str) -> Option<i64> {
	DateTime::parse_from_rfc3339(text).ok().map(|at| at.timestamp_millis())
}

fn base36(mut value: u64) -> String {
	if value == 0 {
		return "0".into();
	}
	let mut digits = Vec::new();
	while value > 0 {
		let digit = (value % 36) as u8;
		digits.push(if digit < 10 { b'0' + digit } else { b'a' + digit - 10 });
		value /= 36;
	}
	digits.reverse();
	String::from_utf8(digits).unwrap_or_default()
}

/// A size as Finder writes it (decimal units).
pub fn size_text(bytes: i64) -> String {
	const UNITS: [&str; 4] = ["KB", "MB", "GB", "TB"];
	if bytes < 1000 {
		return if bytes == 1 { "1 byte".into() } else { format!("{bytes} bytes") };
	}
	let mut value = bytes as f64 / 1000.0;
	let mut unit = 0;
	while value >= 999.95 && unit + 1 < UNITS.len() {
		value /= 1000.0;
		unit += 1;
	}
	if value < 10.0 { format!("{value:.1} {}", UNITS[unit]) } else { format!("{value:.0} {}", UNITS[unit]) }
}

/// A folder of its own for each test, removed when it ends.
#[cfg(test)]
pub(crate) mod testing {
	use std::path::PathBuf;

	use crate::store::Store;

	pub struct Scratch(pub PathBuf);

	impl Scratch {
		pub fn new(name: &str) -> Scratch {
			let dir = std::env::temp_dir().join(format!("kite-drive-{name}-{}", std::process::id()));
			let _ = std::fs::remove_dir_all(&dir);
			std::fs::create_dir_all(&dir).expect("a scratch folder");
			Scratch(dir)
		}

		pub fn store(&self) -> Store {
			Store::open(&self.0.join("mail.sqlite"), false).expect("the cache opens")
		}
	}

	impl Drop for Scratch {
		fn drop(&mut self) {
			let _ = std::fs::remove_dir_all(&self.0);
		}
	}
}

#[cfg(test)]
mod tests {
	use super::*;
	use serde_json::json;

	#[test]
	fn rows_parse_and_tag_their_bytes_as_the_server_does() {
		let row = json!({
			"id": "f1", "kind": "file", "name": "Plan.PDF", "size": 123456, "contentType": "application/pdf",
			"parentId": "d1", "ownerId": "u1", "ownerName": "Ada", "role": "owner", "shared": true,
			"trashedAt": null, "updatedAt": "2026-12-15T09:30:00.123Z",
		});
		let item = Item::from_server(&row).unwrap();
		assert_eq!(item.name_folded, "plan.pdf");
		assert_eq!(item.updated_at, 1_797_327_000_123);
		// `"${id}-${updatedAt.getTime().toString(36)}-${size.toString(36)}"`
		assert_eq!(item.etag(), "\"f1-mxoi38zf-2n9c\"");
		assert_eq!(base36(35), "z");
		assert_eq!(base36(36), "10");
		assert_eq!(item.browser_path(), "/drive/f/d1");
		assert!(
			Item::from_server(&json!({ "id": "x", "kind": "link", "updatedAt": "2026-01-01T00:00:00Z" })).is_none()
		);
	}

	#[test]
	fn places_and_their_queries() {
		for key in ["my", "recent", "shared", "trash", "folder:abc", "search"] {
			assert_eq!(Place::parse(key).unwrap().key(), key);
		}
		assert_eq!(Place::parse("folder:"), None);
		assert_eq!(Place::View(View::Recent).query(None, 500, None), "/api/drive/items?view=recent&limit=500");
		assert_eq!(
			Place::Folder("a b".into()).query(Some("c1"), 500, None),
			"/api/drive/items?view=my&parent=a+b&limit=500&cursor=c1"
		);
		assert_eq!(Place::Search.query(None, 100, Some("q&a")), "/api/drive/items?view=my&q=q%26a&limit=100");
	}

	#[test]
	fn sizes_read_like_finder() {
		assert_eq!(size_text(0), "0 bytes");
		assert_eq!(size_text(1), "1 byte");
		assert_eq!(size_text(1_500), "1.5 KB");
		assert_eq!(size_text(999_999), "1.0 MB");
		assert_eq!(size_text(52_000_000), "52 MB");
		assert_eq!(size_text(3_200_000_000), "3.2 GB");
	}
}
