import Foundation
import KiteSpikeCore

// kite-spike-report [--last N] [--reset]
// Prints the timing table from timings.csv. --last N keeps only the newest N runs; --reset deletes the log.

var lastRuns: Int?
var arguments = CommandLine.arguments.dropFirst().makeIterator()
while let argument = arguments.next() {
	switch argument {
	case "--last":
		lastRuns = arguments.next().flatMap(Int.init)
	case "--reset":
		try? FileManager.default.removeItem(at: SpikePaths.timings)
		print("Deleted \(SpikePaths.timings.path)")
		exit(0)
	case "-h", "--help":
		print("usage: kite-spike-report [--last N] [--reset]   (log: \(SpikePaths.timings.path))")
		exit(0)
	default:
		print("unknown argument \(argument); try --help")
		exit(2)
	}
}

guard let csv = try? String(contentsOf: SpikePaths.timings, encoding: .utf8) else {
	print("No timings yet at \(SpikePaths.timings.path). Run the app (or scripts/bench.sh) first.")
	exit(1)
}
let samples = ResultsTable.parse(csv)
var runs: Set<String>?
if let lastRuns {
	var order: [String] = []
	for sample in samples where !order.contains(sample.run) { order.append(sample.run) }
	runs = Set(order.suffix(lastRuns))
}
print(ResultsTable.render(samples, runs: runs))
