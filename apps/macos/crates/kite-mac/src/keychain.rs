//! Secrets per Kite server and user (PLAN.md, section 1.2): the app's OAuth tokens, never a password. On macOS they
//! are generic passwords in the login Keychain under the service [`KEYCHAIN_SERVICE`]; elsewhere they live in
//! memory.

use std::collections::HashMap;
use std::sync::Mutex;

/// The Keychain service every secret of the app is filed under: the bundle id.
pub const KEYCHAIN_SERVICE: &str = "net.midego.kite";

/// The Keychain account for a server and user: `<user>@<server origin>`, so two users of one server, or one
/// address on two servers, never share a token.
pub fn token_account(server_origin: &str, user: &str) -> String {
	format!("{user}@{}", server_origin.trim_end_matches('/'))
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct KeychainError {
	/// The `OSStatus` on macOS, 0 elsewhere.
	pub code: i32,
	pub message: String,
}

impl std::fmt::Display for KeychainError {
	fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
		write!(f, "keychain error {}: {}", self.code, self.message)
	}
}

impl std::error::Error for KeychainError {}

pub trait Keychain: Send + Sync {
	/// Stores a secret, replacing one that is there.
	fn set(&self, service: &str, account: &str, secret: &[u8]) -> Result<(), KeychainError>;
	/// The secret, or None when there is none.
	fn get(&self, service: &str, account: &str) -> Result<Option<Vec<u8>>, KeychainError>;
	/// Removes a secret; returns whether there was one.
	fn delete(&self, service: &str, account: &str) -> Result<bool, KeychainError>;
}

#[derive(Default)]
pub struct MemoryKeychain {
	secrets: Mutex<HashMap<(String, String), Vec<u8>>>,
}

impl MemoryKeychain {
	fn secrets(&self) -> std::sync::MutexGuard<'_, HashMap<(String, String), Vec<u8>>> {
		self.secrets.lock().unwrap_or_else(std::sync::PoisonError::into_inner)
	}
}

impl Keychain for MemoryKeychain {
	fn set(&self, service: &str, account: &str, secret: &[u8]) -> Result<(), KeychainError> {
		self.secrets().insert((service.into(), account.into()), secret.to_vec());
		Ok(())
	}

	fn get(&self, service: &str, account: &str) -> Result<Option<Vec<u8>>, KeychainError> {
		Ok(self.secrets().get(&(service.into(), account.into())).cloned())
	}

	fn delete(&self, service: &str, account: &str) -> Result<bool, KeychainError> {
		Ok(self.secrets().remove(&(service.into(), account.into())).is_some())
	}
}

#[cfg(target_os = "macos")]
pub use system::SystemKeychain;

#[cfg(target_os = "macos")]
mod system {
	use security_framework::passwords;

	use super::{Keychain, KeychainError};

	/// `errSecItemNotFound`.
	const ITEM_NOT_FOUND: i32 = -25300;

	/// The login Keychain, through Security.framework's generic passwords.
	#[derive(Default)]
	pub struct SystemKeychain;

	fn error(error: security_framework::base::Error) -> KeychainError {
		KeychainError { code: error.code(), message: error.to_string() }
	}

	impl Keychain for SystemKeychain {
		fn set(&self, service: &str, account: &str, secret: &[u8]) -> Result<(), KeychainError> {
			passwords::set_generic_password(service, account, secret).map_err(error)
		}

		fn get(&self, service: &str, account: &str) -> Result<Option<Vec<u8>>, KeychainError> {
			match passwords::get_generic_password(service, account) {
				Ok(secret) => Ok(Some(secret)),
				Err(e) if e.code() == ITEM_NOT_FOUND => Ok(None),
				Err(e) => Err(error(e)),
			}
		}

		fn delete(&self, service: &str, account: &str) -> Result<bool, KeychainError> {
			match passwords::delete_generic_password(service, account) {
				Ok(()) => Ok(true),
				Err(e) if e.code() == ITEM_NOT_FOUND => Ok(false),
				Err(e) => Err(error(e)),
			}
		}
	}
}

#[cfg(test)]
mod tests {
	use super::*;

	/// The contract every keychain keeps.
	pub fn exercise(keychain: &dyn Keychain, service: &str) {
		let account = token_account("https://kite.example/", "ada@example.com");
		assert_eq!(account, "ada@example.com@https://kite.example");
		let _ = keychain.delete(service, &account);
		assert_eq!(keychain.get(service, &account).expect("get"), None);
		keychain.set(service, &account, b"first").expect("set");
		keychain.set(service, &account, b"second").expect("replace");
		assert_eq!(keychain.get(service, &account).expect("get").as_deref(), Some(&b"second"[..]));
		assert!(keychain.delete(service, &account).expect("delete"));
		assert!(!keychain.delete(service, &account).expect("delete again"));
		assert_eq!(keychain.get(service, &account).expect("get"), None);
	}

	/// The login Keychain, on macOS when `KITE_KEYCHAIN_TESTS=1` (CI sets it): a developer's run never writes to
	/// their Keychain unasked. Uses its own service name, so it never touches the app's items.
	#[cfg(target_os = "macos")]
	#[test]
	fn the_system_keychain_keeps_the_contract() {
		if std::env::var("KITE_KEYCHAIN_TESTS").as_deref() != Ok("1") {
			eprintln!("skipped: set KITE_KEYCHAIN_TESTS=1 to use the login Keychain");
			return;
		}
		exercise(&SystemKeychain, "net.midego.kite.tests");
	}

	#[test]
	fn the_memory_keychain_keeps_the_contract() {
		exercise(&MemoryKeychain::default(), KEYCHAIN_SERVICE);
		let platform = crate::MemoryPlatform::default();
		exercise(crate::Platform::keychain(&platform), "net.midego.kite.test");
	}
}
