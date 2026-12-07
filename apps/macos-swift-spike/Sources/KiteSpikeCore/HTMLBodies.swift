import Foundation

/// Synthetic HTML bodies in the shapes real mail takes: table layouts with inline styles, remote images and tracking
/// pixels (which the reader must block), buttons, quoted replies. Stored as Kite stores HTML: already sanitized, no scripts.
enum HTMLBodies {
	static func escape(_ text: String) -> String {
		var out = ""
		out.reserveCapacity(text.count)
		for character in text {
			switch character {
			case "&": out += "&amp;"
			case "<": out += "&lt;"
			case ">": out += "&gt;"
			case "\"": out += "&quot;"
			default: out.append(character)
			}
		}
		return out
	}

	static func paragraphsHTML(_ text: String, style: String = "") -> String {
		text.components(separatedBy: "\n\n").map { "<p style=\"margin:0 0 12px;\(style)\">\(escape($0))</p>" }.joined()
	}

	static func personal(text: String, quoted: String, quotedFrom: String?) -> String {
		var html = "<div dir=\"auto\" style=\"font-family:-apple-system,Helvetica,Arial,sans-serif;font-size:15px\">"
		html += paragraphsHTML(text)
		if !quoted.isEmpty {
			html += "<div style=\"color:#6b6f85;margin-top:16px\">On a weekday, \(escape(quotedFrom ?? "someone")) wrote:</div>"
			html += "<blockquote style=\"margin:8px 0 0;padding-left:12px;border-left:3px solid #c9cce0;color:#4a4e66\">"
			html += paragraphsHTML(quoted)
			html += "</blockquote>"
		}
		return html + "</div>"
	}

	static func support(text: String, quoted: String, ticket: String) -> String {
		var html = "<table role=\"presentation\" width=\"100%\" style=\"font-family:Helvetica,Arial,sans-serif;font-size:14px\">"
		html += "<tr><td style=\"padding:0 0 12px;color:#7a7f99;font-size:12px\">\(escape(ticket)) · reply above this line</td></tr>"
		html += "<tr><td>\(paragraphsHTML(text))</td></tr>"
		if !quoted.isEmpty {
			html += "<tr><td><blockquote style=\"margin:12px 0 0;padding-left:12px;border-left:3px solid #d5d8ea\">"
			html += paragraphsHTML(quoted, style: "color:#555a73") + "</blockquote></td></tr>"
		}
		html += "<tr><td style=\"padding-top:16px;color:#9a9eb5;font-size:11px\">Support · example.com · "
		html += "<a href=\"https://help.example.com/tickets\">View the ticket</a></td></tr></table>"
		return html
	}

	static func newsletter(random: inout SeededRandom, id: Int64, headline: String, text: String) -> String {
		var html = """
			<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#f4f5f8;font-family:Helvetica,Arial,sans-serif">
			<tr><td align="center" style="padding:24px 0">
			<table role="presentation" width="600" cellpadding="0" cellspacing="0" style="background:#ffffff;border-radius:8px;overflow:hidden">
			<tr><td><img src="https://images.example.net/newsletter/\(id)/hero.jpg" width="600" height="240" alt="\(escape(headline))" style="display:block;width:100%;height:auto"></td></tr>
			<tr><td style="padding:24px 32px;color:#22253a;font-size:16px;line-height:1.5">
			<h1 style="font-size:24px;line-height:1.25;margin:0 0 16px">\(escape(headline))</h1>
			\(paragraphsHTML(text))
			"""
		for article in 0..<random.int(3...6) {
			let title = random.pick(Corpus.headlines)
			html += """
				<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin:20px 0;border-top:1px solid #e6e8f0">
				<tr><td width="140" valign="top" style="padding:16px 16px 0 0"><img src="https://images.example.net/newsletter/\(id)/article-\(article).jpg" width="140" height="96" alt="" style="display:block;border-radius:6px"></td>
				<td valign="top" style="padding-top:16px"><h2 style="font-size:18px;margin:0 0 6px;color:#22253a">\(escape(title))</h2>
				<p style="margin:0 0 8px;color:#4a4e66;font-size:15px">\(escape(random.pick(Corpus.sentences))) \(escape(random.pick(Corpus.sentences)))</p>
				<a href="https://news.example.net/read/\(id)/\(article)" style="color:#3341a8;font-weight:bold;text-decoration:none">Read the story →</a></td></tr>
				</table>
				"""
		}
		html += """
			<p style="margin:24px 0"><a href="https://news.example.net/read/\(id)" style="background:#3341a8;color:#ffffff;padding:12px 20px;border-radius:6px;text-decoration:none;display:inline-block">Open in your browser</a></p>
			</td></tr>
			<tr><td style="padding:16px 32px 24px;font-size:12px;line-height:1.5;color:#7a7f99;background:#fafbfd">
			You receive this because you subscribed at example.net. <a href="https://news.example.net/unsubscribe/\(id)" style="color:#7a7f99">Unsubscribe</a> · Example Street 1, 1000 AA Example City
			</td></tr></table>
			<img src="https://track.example.net/open/\(id).gif" width="1" height="1" alt="" style="display:block">
			</td></tr></table>
			"""
		return html
	}

	static func receipt(random: inout SeededRandom, id: Int64, shop: String, text: String) -> String {
		var rows = ""
		var total = 0
		for _ in 0..<random.int(2...10) {
			let cents = random.int(199...14999)
			total += cents
			rows += """
				<tr><td style="padding:8px 0;border-bottom:1px solid #eceef5">\(escape(random.pick(Corpus.headlines)))</td>
				<td align="right" style="padding:8px 0;border-bottom:1px solid #eceef5;font-variant-numeric:tabular-nums">€\(cents / 100),\(String(format: "%02d", cents % 100))</td></tr>
				"""
		}
		return """
			<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="font-family:Helvetica,Arial,sans-serif;font-size:14px;color:#22253a">
			<tr><td style="padding:0 0 16px"><img src="https://images.example.net/shops/logo-\(id % 7).png" width="120" height="32" alt="Logo"></td></tr>
			<tr><td><h1 style="font-size:20px;margin:0 0 12px">\(escape(shop))</h1>\(paragraphsHTML(text))</td></tr>
			<tr><td><table role="presentation" width="100%" cellpadding="0" cellspacing="0">\(rows)
			<tr><td style="padding:12px 0;font-weight:bold">Total</td><td align="right" style="padding:12px 0;font-weight:bold">€\(total / 100),\(String(format: "%02d", total % 100))</td></tr>
			</table></td></tr>
			<tr><td style="padding-top:16px;font-size:12px;color:#7a7f99">The PDF invoice is attached. Questions? Reply to this message.</td></tr>
			</table>
			"""
	}

	static func notification(text: String, title: String) -> String {
		"""
		<div style="font-family:-apple-system,Helvetica,Arial,sans-serif;font-size:14px;color:#22253a;max-width:520px">
		<h2 style="font-size:18px;margin:0 0 12px">\(escape(title))</h2>
		\(paragraphsHTML(String(text.prefix(400))))
		<p><a href="https://app.example.com/notifications" style="color:#3341a8">Open settings</a></p>
		<img src="https://track.example.com/pixel.gif" width="1" height="1" alt="">
		</div>
		"""
	}
}
