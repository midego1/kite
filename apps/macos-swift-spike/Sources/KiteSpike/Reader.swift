import AppKit
import KiteSpikeCore
import SwiftUI
import WebKit

/// One warm WKWebView reused for every conversation: created right after launch so the first open does not pay for
/// starting WebKit's processes. JavaScript is off, storage is in memory only, and nothing remote loads: the
/// document's Content-Security-Policy refuses every remote URL at once and a content rule list blocks http(s) loads
/// as a second line. Links never navigate the reader.
@MainActor
final class WebViewPool: NSObject, WKNavigationDelegate {
	static let shared = WebViewPool()

	let reader: WKWebView
	private var pendingNavigation: WKNavigation?
	private var pendingSpan: Span?
	private var pendingDetail = ""

	static let blockRemoteRules = """
		[{"trigger":{"url-filter":"^https?://"},"action":{"type":"block"}}]
		"""

	override init() {
		let configuration = WKWebViewConfiguration()
		configuration.websiteDataStore = .nonPersistent()
		configuration.defaultWebpagePreferences.allowsContentJavaScript = false
		configuration.suppressesIncrementalRendering = false
		reader = WKWebView(frame: NSRect(x: 0, y: 0, width: 600, height: 600), configuration: configuration)
		super.init()
		reader.navigationDelegate = self
		reader.allowsBackForwardNavigationGestures = false
		reader.loadHTMLString(ThreadHTML.blank, baseURL: nil)
		let ruleStore: WKContentRuleListStore? = WKContentRuleListStore.default()
		ruleStore?.compileContentRuleList(
			forIdentifier: "kite-spike-block-remote", encodedContentRuleList: Self.blockRemoteRules
		) { [weak self] list, _ in
			guard let list else { return }
			Task { @MainActor in self?.reader.configuration.userContentController.add(list) }
		}
	}

	/// Loads a conversation; `span` started when it was selected and ends when WebKit has loaded the document (nil
	/// when the open conversation is drawn again because its bodies arrived: nothing is measured then).
	func load(_ html: String, span: Span?, detail: String) {
		// A redraw while an open is still being measured keeps that measurement (it then ends with the redraw).
		if span != nil || pendingSpan == nil {
			pendingSpan = span
			pendingDetail = detail
		}
		pendingNavigation = reader.loadHTMLString(html, baseURL: nil)
	}

	func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
		guard let span = pendingSpan, navigation === pendingNavigation else { return }
		pendingSpan = nil
		pendingNavigation = nil
		let ms = span.end()
		TimingLog.shared.record(.threadOpenRendered, ms, detail: pendingDetail)
		AppModel.shared.renderFinished(ms)
	}

	func webView(_ webView: WKWebView, decidePolicyFor navigationAction: WKNavigationAction) async
		-> WKNavigationActionPolicy
	{
		// Only the reader's own documents load (`loadHTMLString` without a base URL: about:blank in the main frame).
		// Everything else is cancelled: a clicked link (the real app would open it in the browser), a meta refresh,
		// a form, a frame. This holds also before the content rule list is compiled, right after launch.
		ReaderPolicy.allows(
			url: navigationAction.request.url, mainFrame: navigationAction.targetFrame?.isMainFrame ?? false,
			linkActivated: navigationAction.navigationType == .linkActivated) ? .allow : .cancel
	}
}

/// The reader's WKWebView inside SwiftUI. Always the same instance, so it stays warm.
struct ReaderWebView: NSViewRepresentable {
	func makeNSView(context: Context) -> WKWebView { WebViewPool.shared.reader }
	func updateNSView(_ nsView: WKWebView, context: Context) {}
}

/// Builds one HTML document for a conversation: earlier messages folded in `<details>` (no script needed),
/// the newest open. Bodies are inserted as stored (Kite stores sanitized HTML); plain text is escaped.
enum ThreadHTML {
	static let csp =
		"default-src 'none'; img-src data:; style-src 'unsafe-inline'; font-src data:; form-action 'none'; base-uri 'none'"

	static let head = """
		<!doctype html><html><head><meta charset="utf-8">
		<meta http-equiv="Content-Security-Policy" content="\(csp)">
		<meta name="color-scheme" content="light">
		<style>
		body{margin:0;padding:8px 28px 40px;font:15px/1.55 -apple-system,system-ui,sans-serif;color:#1c2147;background:#fbfbfe}
		details,article{border-bottom:1px solid rgba(40,50,110,.1);padding:12px 0}
		summary{cursor:default;list-style:none;display:flex;gap:12px;color:#3d4470;font-size:13.5px}
		summary::-webkit-details-marker{display:none}
		summary b{color:#1c2147;min-width:9em}
		summary span{flex:1;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
		dl{display:grid;grid-template-columns:3.5em 1fr;gap:2px 8px;margin:0 0 14px;font-size:13px;color:#3d4470}
		dt{font-weight:600}dd{margin:0}
		.body{max-width:46em;overflow-x:auto}
		.plain{white-space:pre-wrap}
		.loading{color:#6b7096;font-size:13px;font-style:italic}
		img{max-width:100%;height:auto}
		</style></head><body>
		"""

	static var blank: String { head + "</body></html>" }

	static func document(_ messages: [MessageDetail], mailbox: MailboxInfo?) -> String {
		var html = head
		html.reserveCapacity(messages.reduce(4096) { $0 + ($1.html?.utf8.count ?? $1.text.utf8.count) + 600 })
		for (index, message) in messages.enumerated() {
			let isLast = index == messages.count - 1
			let date = Formatters.full.string(from: Date(timeIntervalSince1970: TimeInterval(message.receivedAt)))
			let section =
				"<dl><dt>From</dt><dd>\(escape(message.fromName)) &lt;\(escape(message.fromAddr))&gt;</dd>"
				+ "<dt>To</dt><dd>\(escape(message.toAddr))</dd><dt>Date</dt><dd>\(escape(date))</dd></dl>"
				+ "<div class=\"body\">"
				+ body(message)
				+ "</div>"
			if isLast {
				html += "<article>\(section)</article>"
			} else {
				let previewText = message.bodyLoaded && !message.text.isEmpty ? message.text : message.snippet
				let preview = escape(String(previewText.replacingOccurrences(of: "\n", with: " ").prefix(140)))
				html += "<details><summary><b>\(escape(message.fromName))</b><span>\(preview)</span>"
				html += "<time>\(escape(Formatters.time(message.receivedAt)))</time></summary>\(section)</details>"
			}
		}
		return html + "</body></html>"
	}

	/// The stored body (sanitized HTML as Kite serves it, or escaped plain text), or the preview while a synced
	/// message's body is still on its way.
	static func body(_ message: MessageDetail) -> String {
		guard message.bodyLoaded else {
			return "<div class=\"plain\">\(escape(message.snippet))</div><p class=\"loading\">Loading the message…</p>"
		}
		return message.html ?? "<div class=\"plain\">\(escape(message.text))</div>"
	}

	static func escape(_ text: String) -> String {
		text.replacingOccurrences(of: "&", with: "&amp;").replacingOccurrences(of: "<", with: "&lt;")
			.replacingOccurrences(of: ">", with: "&gt;").replacingOccurrences(of: "\"", with: "&quot;")
	}
}
