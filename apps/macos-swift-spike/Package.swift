// swift-tools-version: 6.0
// Kite macOS spike, native variant (SwiftUI + AppKit, GRDB/SQLite with FTS5).
// A prototype that measures the speed budgets in docs/notes/macos-app-plan.md, on the seeded demo data or on a
// signed-in Kite account's synced mail (read only).

import PackageDescription

let package = Package(
	name: "KiteSpike",
	platforms: [.macOS("26.0")],
	products: [
		.executable(name: "KiteSpike", targets: ["KiteSpike"]),
		.executable(name: "kite-spike-seed", targets: ["KiteSpikeSeed"]),
		.executable(name: "kite-spike-report", targets: ["KiteSpikeReport"]),
	],
	dependencies: [
		.package(url: "https://github.com/groue/GRDB.swift.git", from: "7.12.0"),
	],
	targets: [
		.target(
			name: "KiteSpikeCore",
			dependencies: [.product(name: "GRDB", package: "GRDB.swift")]
		),
		.executableTarget(name: "KiteSpike", dependencies: ["KiteSpikeCore"]),
		.executableTarget(name: "KiteSpikeSeed", dependencies: ["KiteSpikeCore"]),
		.executableTarget(name: "KiteSpikeReport", dependencies: ["KiteSpikeCore"]),
		.testTarget(name: "KiteSpikeCoreTests", dependencies: ["KiteSpikeCore"]),
	],
	// Swift 5 language mode keeps strict-concurrency diagnostics as warnings in a spike.
	swiftLanguageModes: [.v5]
)
