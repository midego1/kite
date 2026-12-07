// Hashes every field the Swift spike's generator produces (FNV-1a, a separator after each field), for a fixed
// clock, exactly as `kite-gpui-seed --fingerprint` does in Rust. Used by scripts/same-data.sh.
import Foundation

var hash: UInt64 = 0xcbf2_9ce4_8422_2325
func feed(_ text: String) {
	for byte in text.utf8 {
		hash ^= UInt64(byte)
		hash = hash &* 0x100_0000_01b3
	}
	hash ^= 0x1f
	hash = hash &* 0x100_0000_01b3
}

let count = Int(CommandLine.arguments.dropFirst().first ?? "50000") ?? 50000
let now: Int64 = 1_765_000_000
var random = SeededRandom(seed: 0x4B49_5445)
let generator = Generator()
var produced = 0
var nextMessageId: Int64 = 1
var nextThreadId: Int64 = 1
while produced < count {
	let thread = generator.makeThread(
		random: &random, threadId: nextThreadId, firstMessageId: nextMessageId, now: now, limit: count - produced)
	nextThreadId += 1
	nextMessageId += Int64(thread.count)
	produced += thread.count
	for d in thread {
		for field in [
			String(d.id), String(d.threadId), String(d.mailboxId), d.folder.rawValue, d.outbound ? "1" : "0", d.fromName,
			d.fromAddr, d.toAddr, d.subject, d.text, d.html ?? "nil", String(d.receivedAt), d.read ? "1" : "0",
			d.starred ? "1" : "0", d.hasAttachment ? "1" : "0",
		] { feed(field) }
	}
}
print("swift messages=\(produced) threads=\(nextThreadId - 1) fnv=\(String(hash, radix: 16))")
