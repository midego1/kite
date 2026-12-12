import Foundation

/// Reads `timings.csv` and prints one row per metric: count, median, 95th percentile, worst, budget and a verdict.
public enum ResultsTable {
	public struct Sample {
		public let run: String
		public let metric: String
		public let value: Double
		public let detail: [String: String]
	}

	public static func parse(_ csv: String) -> [Sample] {
		var samples: [Sample] = []
		for line in csv.split(separator: "\n").dropFirst() {
			let fields = line.split(separator: ",", maxSplits: 4, omittingEmptySubsequences: false).map(String.init)
			guard fields.count >= 4, let value = Double(fields[3]) else { continue }
			var detail: [String: String] = [:]
			if fields.count == 5 {
				for pair in fields[4].split(separator: ";") {
					let parts = pair.split(separator: "=", maxSplits: 1).map(String.init)
					if parts.count == 2 { detail[parts[0].trimmingCharacters(in: .whitespaces)] = parts[1] }
				}
			}
			samples.append(Sample(run: fields[1], metric: fields[2], value: value, detail: detail))
		}
		return samples
	}

	static func percentile(_ sorted: [Double], _ p: Double) -> Double {
		guard !sorted.isEmpty else { return .nan }
		let rank = p * Double(sorted.count - 1)
		let low = Int(rank.rounded(.down))
		let high = Int(rank.rounded(.up))
		return sorted[low] + (sorted[high] - sorted[low]) * (rank - Double(low))
	}

	/// The Markdown table. `runs` limits it to those run ids (nil means every run in the file).
	public static func render(_ samples: [Sample], runs: Set<String>? = nil) -> String {
		let selected = samples.filter { runs == nil || runs!.contains($0.run) }
		var out = ""
		if let machine = selected.last(where: { $0.metric == "machine" }) {
			let facts = machine.detail.sorted { $0.key < $1.key }.map { "\($0.key)=\($0.value)" }.joined(separator: ", ")
			out += "Machine: \(facts)\n"
		}
		if let data = selected.last(where: { $0.metric == "dataset" }) {
			out += "Dataset: \(Int(data.value)) messages, \(data.detail["conversations"] ?? "?") conversations\n"
		}
		let runCount = Set(selected.map(\.run)).count
		out += "Runs: \(runCount)\n\n"
		out += "| Metric | n | p50 | p95 | worst | Budget | Verdict |\n|---|---:|---:|---:|---:|---|---|\n"

		var groups: [String: [Sample]] = [:]
		var order: [String] = []
		for sample in selected where sample.metric != "machine" && sample.metric != "dataset" {
			var key = sample.metric
			if let kind = sample.detail["kind"] { key += " (\(kind))" }
			if groups[key] == nil { order.append(key) }
			groups[key, default: []].append(sample)
		}
		let preferred = Metric.allCases.map(\.rawValue)
		order.sort { a, b in
			let ia = preferred.firstIndex { a.hasPrefix($0) } ?? 99
			let ib = preferred.firstIndex { b.hasPrefix($0) } ?? 99
			return ia == ib ? a < b : ia < ib
		}
		for key in order {
			let group = groups[key] ?? []
			let values = group.map(\.value).sorted()
			let p50 = percentile(values, 0.5)
			let p95 = percentile(values, 0.95)
			let metricName = String(key.split(separator: " ").first ?? "")
			let metric = Metric(rawValue: metricName)
			let budget: String
			let verdict: String
			if metric == .scrollFPS {
				let display = group.compactMap { Double($0.detail["display_hz"] ?? "") }.max() ?? 60
				let target = display * 0.97
				budget = "≥ \(format(target)) fps (display \(format(display)) Hz)"
				verdict = p50 >= target ? "pass" : "FAIL"
			} else if metric == .scrollHitchPercent {
				budget = "≤ 1 %"
				verdict = p50 <= 1 ? "pass" : "FAIL"
			} else if let limit = metric?.budgetMs {
				let effective = (metric == .launchFirstRows && key.contains("warm")) ? 150 : limit
				budget = "≤ \(format(effective)) ms (p95)"
				verdict = p95 <= effective ? "pass" : "FAIL"
			} else {
				budget = "–"
				verdict = "info"
			}
			let worst = metric == .scrollFPS ? (values.first ?? .nan) : (values.last ?? .nan)
			out += "| \(key) | \(values.count) | \(format(p50)) | \(format(p95)) | \(format(worst)) | \(budget) | \(verdict) |\n"
		}
		return out
	}

	static func format(_ value: Double) -> String {
		value.isNaN ? "–" : (value >= 100 ? String(format: "%.0f", value) : String(format: "%.1f", value))
	}
}
