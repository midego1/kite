import AppKit
import KiteSpikeCore

/// The scripted run behind `scripts/bench.sh` (KITE_SPIKE_AUTOBENCH=1): opens 40 conversations one after another,
/// types five searches a letter at a time, switches between List and Side by side six times, runs the scroll bench
/// in the list and in a lane, then quits. Every step is recorded like a manual one (search as kind=auto).
@MainActor
struct AutoBench {
	let model: AppModel

	func run() async {
		await pause(800)
		model.setLayout(.list)
		await pause(300)

		// Opening conversations, as holding j would.
		for _ in 0..<40 {
			model.activeTable?.moveSelection(by: 1)
			await waitForRender()
			await pause(60)
		}

		// Searching, one keystroke at a time.
		model.searchKind = "auto"
		for query in ["invoice", "kite launch", "meeting notes", "refund", "rotterdam shipment"] {
			var typed = ""
			for character in query {
				typed.append(character)
				model.runSearch(typed)
				await pause(90)
			}
			model.runSearch("")
			await pause(200)
		}
		model.searchKind = "live"

		// Switching views.
		for _ in 0..<6 {
			model.toggleLayout()
			await pause(700)
		}
		if model.layout != .list {
			model.setLayout(.list)
			await pause(700)
		}

		// Scrolling the list, then the first lane.
		await scrollBench()
		model.setLayout(.lanes)
		await pause(800)
		await scrollBench()
		model.setLayout(.list)
		await pause(500)

		if model.autoQuit || model.autoBench {
			TimingLog.shared.record(name: "bench_done", 0, detail: "ok=1")
			NSApp.terminate(nil)
		}
	}

	private func scrollBench() async {
		guard let table = model.activeTable else { return }
		var finished = false
		table.meter.runBench(seconds: 5) { finished = true }
		var waited = 0
		while !finished && waited < 8000 {
			await pause(50)
			waited += 50
		}
	}

	private func waitForRender() async {
		var waited = 0
		while model.renderPending && waited < 1500 {
			await pause(2)
			waited += 2
		}
	}

	private func pause(_ milliseconds: Int) async {
		try? await Task.sleep(for: .milliseconds(milliseconds))
	}
}
