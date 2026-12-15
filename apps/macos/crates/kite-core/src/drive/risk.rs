//! Which Drive files the app does not open by itself: the web's attachment rules (`needsRiskReview` in
//! `src/lib/email/attachment-risk.ts`: programs, macros, disk images, web pages, containers, archives, a document
//! name with a second extension, hidden characters, a type declared as a program), plus what runs code on a Mac
//! (`.terminal`, `.fileloc`, `.workflow`, `.scpt`, ...). A file someone shared with these is shown in Finder instead,
//! where Gatekeeper checks it (downloads are quarantined, `download::quarantine`) and the person decides.
//!
//! Like the web's, these rules stop a one-click open of things that are dangerous by design; they do not find
//! malware in an ordinary-looking file.

/// Run code when opened: the web's list, then the Mac's own.
const PROGRAM_EXTENSIONS: &[&str] = &[
	"apk",
	"app",
	"appimage",
	"application",
	"appx",
	"bat",
	"chm",
	"cmd",
	"com",
	"command",
	"cpl",
	"deb",
	"desktop",
	"diagcab",
	"dll",
	"dmg",
	"exe",
	"gadget",
	"hlp",
	"hta",
	"inf",
	"jar",
	"jnlp",
	"js",
	"jse",
	"library-ms",
	"lnk",
	"msc",
	"msi",
	"msix",
	"msp",
	"pif",
	"pkg",
	"ps1",
	"ps1xml",
	"psm1",
	"py",
	"reg",
	"rpm",
	"scf",
	"scr",
	"settingcontent-ms",
	"sh",
	"url",
	"vb",
	"vbe",
	"vbs",
	"webloc",
	"ws",
	"wsc",
	"wsf",
	"wsh",
	"xll",
	// macOS: shortcuts, Terminal and Automator files, AppleScript, installers, profiles and bundles that load code.
	"action",
	"applescript",
	"bash",
	"bundle",
	"csh",
	"dylib",
	"fileloc",
	"inetloc",
	"kext",
	"ksh",
	"mobileconfig",
	"mpkg",
	"osax",
	"pl",
	"plugin",
	"prefpane",
	"rb",
	"scpt",
	"scptd",
	"shortcut",
	"terminal",
	"tool",
	"workflow",
	"zsh",
];
/// Office formats that carry macros or pull in live data.
const MACRO_EXTENSIONS: &[&str] =
	&["docm", "dotm", "iqy", "potm", "ppam", "pptm", "sldm", "slk", "xlam", "xlsb", "xlsm", "xltm"];
/// Mount like a disk and can hide programs.
const DISK_IMAGE_EXTENSIONS: &[&str] = &["img", "iso", "vhd", "vhdx", "sparseimage", "sparsebundle"];
/// Open in a browser, where they can show a fake sign-in page.
const WEB_PAGE_EXTENSIONS: &[&str] = &["htm", "html", "mht", "mhtml", "shtml", "svg", "svgz", "xhtml", "webarchive"];
const OTHER_CONTAINER_EXTENSIONS: &[&str] = &["one", "onepkg"];
/// Can hide other files (the web also lets only the server look inside a ZIP).
const ARCHIVE_EXTENSIONS: &[&str] =
	&["7z", "ace", "bz2", "cab", "cpio", "gz", "rar", "tar", "tgz", "xar", "xip", "xz", "zip"];
/// What a disguised name pretends to be: `invoice.pdf.exe`.
const DOCUMENT_LOOKING_EXTENSIONS: &[&str] = &[
	"csv", "doc", "docx", "gif", "jpeg", "jpg", "mp3", "mp4", "pdf", "png", "ppt", "pptx", "rtf", "txt", "xls", "xlsx",
];
const PROGRAM_TYPES: &[&str] = &[
	"application/java-archive",
	"application/vnd.android.package-archive",
	"application/vnd.microsoft.portable-executable",
	"application/x-dosexec",
	"application/x-elf",
	"application/x-executable",
	"application/x-mach-binary",
	"application/x-msdos-program",
	"application/x-msdownload",
	"application/x-msi",
	"application/x-sh",
	"application/x-apple-diskimage",
	"application/vnd.apple.installer+xml",
];
const ZIP_TYPES: &[&str] = &["application/zip", "application/x-zip-compressed"];

/// C0 and C1 controls, and every character a downloaded file's name loses ([`super::download::is_hidden`]: the
/// bidi marks and overrides that reorder text, the web's set, and the invisible spaces and joiners that can split an
/// extension).
fn is_hidden_character(c: char) -> bool {
	c.is_control() || super::download::is_hidden(c)
}

/// Lower-cased extensions after the first dot, as the web reads them: trailing dots and spaces dropped, the name
/// ending at the first `:`.
fn extensions(name: &str) -> Vec<String> {
	let base = name.rsplit(['/', '\\']).next().unwrap_or_default();
	let base = base.split(':').next().unwrap_or_default().to_lowercase();
	let base = base.trim_end_matches(['.', ' ', '\t', '\n', '\r']);
	base.split('.').skip(1).map(|part| part.trim().to_string()).collect()
}

/// Why a file is not opened directly, in a few words for a notice; None for an ordinary file. Both the name and the
/// name the file gets on disk ([`super::download::safe_name`]) are judged: `a:b.terminal` is `a_b.terminal` there,
/// which is what its app is handed.
pub fn risk(name: &str, content_type: &str) -> Option<&'static str> {
	judge(name, content_type).or_else(|| judge(&super::download::safe_name(name), content_type))
}

fn judge(name: &str, content_type: &str) -> Option<&'static str> {
	let found = extensions(name);
	let last = found.last().map(String::as_str).unwrap_or_default();
	let is = |list: &[&str]| list.contains(&last);
	let program = is(PROGRAM_EXTENSIONS);
	let disguising = program || is(MACRO_EXTENSIONS) || is(DISK_IMAGE_EXTENSIONS) || is(WEB_PAGE_EXTENSIONS);
	let decoy = found.len() >= 2 && DOCUMENT_LOOKING_EXTENSIONS.contains(&found[found.len() - 2].as_str());
	let declared = content_type.split(';').next().unwrap_or_default().trim().to_lowercase();
	if name.chars().any(is_hidden_character) {
		Some("its name hides its real type")
	} else if disguising && decoy {
		Some("its name looks like a document but is not one")
	} else if program || PROGRAM_TYPES.contains(&declared.as_str()) {
		Some("it can run a program")
	} else if is(MACRO_EXTENSIONS) {
		Some("it can run macros")
	} else if is(DISK_IMAGE_EXTENSIONS) {
		Some("it opens like a disk and can hide programs")
	} else if is(WEB_PAGE_EXTENSIONS) {
		Some("it opens in a browser and can show a fake sign-in page")
	} else if is(OTHER_CONTAINER_EXTENSIONS) || is(ARCHIVE_EXTENSIONS) || ZIP_TYPES.contains(&declared.as_str()) {
		Some("it can hide other files")
	} else {
		None
	}
}

/// Whether a file goes to Finder instead of being opened (the web's `needsRiskReview`).
pub fn needs_review(name: &str, content_type: &str) -> bool {
	risk(name, content_type).is_some()
}

#[cfg(test)]
mod tests {
	use super::*;

	#[test]
	fn what_runs_code_is_not_opened_directly() {
		for name in [
			"Setup.pkg",
			"Tool.app",
			"Run.terminal",
			"Link.fileloc",
			"script.command",
			"build.sh",
			"Do It.workflow",
			"macro.xlsm",
			"disk.dmg",
			"page.html",
			"photos.zip",
			"invoice.pdf.exe",
			"invoice\u{202e}fdp.exe",
			"report\u{202e}fdp.txt",
			"SETUP.PKG.",
			"a:b.terminal",
			"Run.terminal\u{200B}",
			"Run.terminal\u{FEFF}",
			"Run.terminal\u{2060}",
			"Run.terminal\u{2064}",
			"Run.terminal\u{180E}",
			"Profile.mobileconfig",
			"Do.shortcut",
			"libx.dylib",
		] {
			assert!(needs_review(name, ""), "{name}");
		}
		assert!(needs_review("payload", "application/x-mach-binary"));
		assert!(needs_review("bundle", "application/zip; charset=binary"));
		for name in ["Report.pdf", "photo.jpg", "notes.txt", "deck.pptx", "budget.xlsx", "letter.doc", "README"] {
			assert!(!needs_review(name, "application/pdf"), "{name}");
		}
		assert_eq!(risk("Run.terminal", ""), Some("it can run a program"));
		assert_eq!(risk("invoice.pdf.html", ""), Some("its name looks like a document but is not one"));
	}
}
