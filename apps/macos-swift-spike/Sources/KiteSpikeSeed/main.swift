import Foundation
import KiteSpikeCore

// kite-spike-seed [--count 50000]
// Deletes the spike database (only the spike's own file, in KITE_SPIKE_DIR or ~/Library/Application Support/KiteSpike)
// and seeds it with synthetic mail.

var count = 50_000
var arguments = CommandLine.arguments.dropFirst().makeIterator()
while let argument = arguments.next() {
	switch argument {
	case "--count":
		guard let value = arguments.next().flatMap(Int.init), value > 0 else {
			print("--count needs a positive number")
			exit(2)
		}
		count = value
	case "-h", "--help":
		print("usage: kite-spike-seed [--count N]   (default 50000; database: \(SpikePaths.database.path))")
		exit(0)
	default:
		print("unknown argument \(argument); try --help")
		exit(2)
	}
}

do {
	try SpikePaths.ensureDirectory()
	let path = SpikePaths.database.path
	for suffix in ["", "-wal", "-shm"] {
		try? FileManager.default.removeItem(atPath: path + suffix)
	}
	print("Seeding \(count) messages into \(path)")
	let store = try SpikeStore(path: path)
	let report = try Generator().seed(store: store, messageCount: count) { done in
		print("  \(done) / \(count)")
	}
	print(
		String(
			format: "Done: %d messages in %d threads, %.1f s, %.0f MB", report.messages, report.threads, report.seconds,
			Double(report.bytes) / 1_048_576))
} catch {
	print("Seeding failed: \(error)")
	exit(1)
}
