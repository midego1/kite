import AppKit
import KiteSpikeCore
import SwiftUI

/// The glass layout, roughly: a dusk sky, a smoked rail, a frosted list (or lanes) and a bright reader,
/// one 12 pt gap everywhere so the sky shows between the sheets.
struct RootView: View {
	@ObservedObject var model: AppModel

	var body: some View {
		ZStack(alignment: .bottomTrailing) {
			SkyBackground()
			if let problem = model.loadError {
				VStack(spacing: 16) {
					Text(problem)
						.font(.system(size: 14, design: .monospaced))
					Button("Sign in to Kite…") { model.account.showingSignIn = true }
				}
				.padding(24)
				.background(RoundedRectangle(cornerRadius: 14).fill(Color.white.opacity(0.92)))
				.frame(maxWidth: .infinity, maxHeight: .infinity)
			} else {
				HStack(spacing: 12) {
					RailView(model: model)
						.frame(width: 232)
					if model.layout == .list {
						ListPane(model: model, search: model.search)
							.frame(minWidth: 360, idealWidth: 460, maxWidth: 560)
					} else {
						LanesPane(model: model, search: model.search)
							.frame(minWidth: 640)
					}
					ReaderPane(model: model, reader: model.reader)
						.frame(minWidth: 380, maxWidth: .infinity)
				}
				.padding(12)
				.padding(.top, 16)
			}
			HUDView(hud: model.hud)
				.padding(20)
		}
		.ignoresSafeArea()
		.modifier(SignInSheetPresenter(account: model.account))
	}
}

/// Presents the sign-in sheet; observes the account itself, so the rest of the window is not redrawn by it.
struct SignInSheetPresenter: ViewModifier {
	@ObservedObject var account: AccountController

	func body(content: Content) -> some View {
		content.sheet(isPresented: $account.showingSignIn) {
			SignInSheet(account: account)
		}
	}
}

// MARK: Sky and sheets

struct SkyBackground: View {
	static let stops: [Color] = [
		Color(hex: 0x141C52), Color(hex: 0x22379A), Color(hex: 0x4A6ADE), Color(hex: 0x8690F4), Color(hex: 0xB58AE8),
		Color(hex: 0xF09A90), Color(hex: 0xFFC8A2),
	]

	var body: some View {
		ZStack {
			LinearGradient(colors: Self.stops, startPoint: .topLeading, endPoint: .bottomTrailing)
			RadialGradient(
				colors: [Color(red: 1, green: 0.8, blue: 0.63).opacity(0.7), .clear], center: .bottomTrailing, startRadius: 0,
				endRadius: 700)
			RadialGradient(
				colors: [Color(red: 0.06, green: 0.08, blue: 0.27).opacity(0.75), .clear], center: .topLeading, startRadius: 0,
				endRadius: 650)
		}
		.ignoresSafeArea()
	}
}

/// An AppKit visual effect view blending within the window, so a sheet blurs the sky drawn behind it.
struct VisualEffect: NSViewRepresentable {
	var material: NSVisualEffectView.Material

	func makeNSView(context: Context) -> NSVisualEffectView {
		let view = NSVisualEffectView()
		view.material = material
		view.blendingMode = .withinWindow
		view.state = .active
		return view
	}

	func updateNSView(_ nsView: NSVisualEffectView, context: Context) {
		nsView.material = material
	}
}

enum SheetTone {
	case rail, list, reader, clear

	var tint: Color {
		switch self {
		case .rail: Color(red: 0.13, green: 0.15, blue: 0.38).opacity(0.55)
		case .list: Color.white.opacity(0.72)
		case .reader: Color.white.opacity(0.9)
		case .clear: Color.white.opacity(0.1)
		}
	}

	var edge: Color { self == .rail ? Color.white.opacity(0.18) : Color.white.opacity(0.62) }
}

struct Sheet: ViewModifier {
	let tone: SheetTone

	func body(content: Content) -> some View {
		let shape = RoundedRectangle(cornerRadius: 18, style: .continuous)
		return content
			.background {
				ZStack {
					if tone != .clear { VisualEffect(material: tone == .rail ? .hudWindow : .popover) }
					tone.tint
				}
			}
			.clipShape(shape)
			.overlay(shape.strokeBorder(tone.edge, lineWidth: 1))
			.shadow(color: Color(red: 0.08, green: 0.09, blue: 0.2).opacity(0.4), radius: 22, x: 0, y: 12)
	}
}

extension View {
	func glassSheet(_ tone: SheetTone) -> some View { modifier(Sheet(tone: tone)) }
}

extension Color {
	init(hex: UInt32) {
		self.init(
			red: Double((hex >> 16) & 0xFF) / 255, green: Double((hex >> 8) & 0xFF) / 255, blue: Double(hex & 0xFF) / 255)
	}

	static let ink = Color(nsColor: Palette.ink)
	static let ink2 = Color(nsColor: Palette.ink2)
	static let onDark = Color(red: 0.95, green: 0.96, blue: 1)
	static let onDark2 = Color(red: 0.80, green: 0.83, blue: 0.95)
}

// MARK: Rail

struct RailView: View {
	@ObservedObject var model: AppModel

	var body: some View {
		VStack(alignment: .leading, spacing: 4) {
			Text("Kite")
				.font(.system(size: 20, weight: .bold))
				.foregroundStyle(Color.onDark)
				.padding(.leading, 10)
				.padding(.top, 34)
				.padding(.bottom, 12)
			ForEach(Folder.allCases) { folder in
				let current = model.folder == folder
				let unread = model.counts.unread[FolderCounts.key(mailboxId: model.mailboxFilter, folder: folder)] ?? 0
				Button {
					model.setFolder(folder)
				} label: {
					HStack {
						Text(folder.title)
						Spacer()
						if unread > 0 && (folder == .inbox || folder == .spam) {
							Text("\(unread)").monospacedDigit().font(.system(size: 12, weight: .medium))
						}
					}
					.padding(.horizontal, 10)
					.frame(height: 32)
					.foregroundStyle(current ? Color.ink : Color.onDark)
					.fontWeight(current ? .bold : .regular)
					.background(RoundedRectangle(cornerRadius: 10).fill(current ? Color.white.opacity(0.92) : .clear))
					.contentShape(Rectangle())
				}
				.buttonStyle(.plain)
			}
			Text("MAILBOXES")
				.font(.system(size: 11, weight: .semibold))
				.foregroundStyle(Color.onDark2)
				.padding(.leading, 10)
				.padding(.top, 16)
			mailboxButton(id: nil, name: "All mailboxes", color: nil)
			ForEach(model.mailboxes) { mailbox in
				mailboxButton(id: mailbox.id, name: mailbox.name, color: mailbox.color)
			}
			Spacer()
			Text("j/k or ↑/↓ move, Enter opens, / searches, V lanes, F search query, B scroll bench, H hides the timings.")
				.font(.system(size: 11))
				.foregroundStyle(Color.onDark2)
				.padding(.horizontal, 10)
			AccountFooter(account: model.account)
		}
		.padding(8)
		.glassSheet(.rail)
	}

	private func mailboxButton(id: Int64?, name: String, color: Int?) -> some View {
		let chosen = model.mailboxFilter == id && model.layout == .list
		return Button {
			model.setMailboxFilter(id)
		} label: {
			HStack(spacing: 8) {
				RoundedRectangle(cornerRadius: 2)
					.fill(color.map(Palette.swatchColor) ?? Color.white.opacity(0.7))
					.frame(width: 10, height: 10)
				Text(name)
				Spacer()
			}
			.padding(.horizontal, 10)
			.frame(height: 32)
			.foregroundStyle(Color.onDark)
			.fontWeight(chosen ? .bold : .regular)
			.background(RoundedRectangle(cornerRadius: 10).fill(chosen ? Color.white.opacity(0.2) : .clear))
			.overlay(RoundedRectangle(cornerRadius: 10).strokeBorder(chosen ? Color.white.opacity(0.34) : .clear, lineWidth: 1))
			.contentShape(Rectangle())
		}
		.buttonStyle(.plain)
	}
}

// MARK: List and lanes

struct ListHeader: View {
	@ObservedObject var model: AppModel
	@ObservedObject var search: SearchState

	var body: some View {
		VStack(alignment: .leading, spacing: 10) {
			HStack(spacing: 8) {
				TextField("Search", text: $search.text)
					.textFieldStyle(.roundedBorder)
					.onChange(of: search.text) { _, text in model.runSearch(text) }
				Picker(
					"View",
					selection: Binding(get: { model.layout }, set: { model.setLayout($0) })
				) {
					Text("List").tag(LayoutMode.list)
					Text("Side by side").tag(LayoutMode.lanes)
				}
				.pickerStyle(.segmented)
				.labelsHidden()
				.fixedSize()
			}
			HStack(alignment: .firstTextBaseline) {
				Text(model.folder.title).font(.system(size: 24, weight: .bold)).foregroundStyle(Color.ink)
				let key = FolderCounts.key(mailboxId: model.mailboxFilter, folder: model.folder)
				Text("\(model.counts.total[key] ?? 0) conversations, \(model.counts.unread[key] ?? 0) unread")
					.font(.system(size: 12)).monospacedDigit().foregroundStyle(Color.ink2)
			}
		}
		.padding(.horizontal, 16)
		.padding(.top, 14)
		.padding(.bottom, 8)
	}
}

struct ListPane: View {
	@ObservedObject var model: AppModel
	let search: SearchState

	var body: some View {
		VStack(spacing: 0) {
			ListHeader(model: model, search: search)
			MessageTable(source: model.listSource, style: .list, laneIndex: nil, model: model)
		}
		.glassSheet(.list)
	}
}

struct LanesPane: View {
	@ObservedObject var model: AppModel
	let search: SearchState

	var body: some View {
		VStack(spacing: 12) {
			ListHeader(model: model, search: search)
				.glassSheet(.list)
			HStack(spacing: 12) {
				ForEach(Array(model.laneSources.enumerated()), id: \.offset) { index, source in
					let mailbox = model.mailboxes.first { $0.id == source.mailboxId }
					VStack(spacing: 0) {
						HStack(spacing: 8) {
							RoundedRectangle(cornerRadius: 2)
								.fill(Palette.swatchColor(mailbox?.color ?? 0))
								.frame(width: 8, height: 8)
							Text(mailbox?.address ?? "")
								.font(.system(size: 13, weight: .bold))
								.foregroundStyle(Color.ink)
								.lineLimit(1)
							Spacer()
							let unread = model.counts.unread[FolderCounts.key(mailboxId: source.mailboxId, folder: model.folder)] ?? 0
							Text(unread > 0 ? "\(unread) unread" : "All read")
								.font(.system(size: 12, weight: .medium))
								.monospacedDigit()
								.foregroundStyle(Color.ink2)
						}
						.padding(.horizontal, 14)
						.frame(height: 44)
						MessageTable(source: source, style: .lane, laneIndex: index, model: model)
					}
					.frame(minWidth: 260)
					.glassSheet(.list)
				}
			}
		}
	}
}

// MARK: Reader

struct ReaderPane: View {
	@ObservedObject var model: AppModel
	@ObservedObject var reader: ReaderState

	var body: some View {
		let open = reader.conversation != nil
		return VStack(alignment: .leading, spacing: 0) {
			if let conversation = reader.conversation {
				VStack(alignment: .leading, spacing: 6) {
					Text(conversation.subject)
						.font(.system(size: 22, weight: .bold))
						.foregroundStyle(Color.ink)
						.lineLimit(2)
					HStack(spacing: 8) {
						let mailbox = model.mailbox(conversation.mailboxId)
						RoundedRectangle(cornerRadius: 2)
							.fill(Palette.swatchColor(mailbox?.color ?? 0))
							.frame(width: 8, height: 8)
						Text(mailbox?.address ?? "")
						Text("·")
						Text("\(reader.messages.count) message\(reader.messages.count == 1 ? "" : "s")")
						if reader.remoteImagesBlocked {
							Text("·")
							Text("Remote images blocked")
						}
					}
					.font(.system(size: 12))
					.foregroundStyle(Color.ink2)
				}
				.padding(.horizontal, 28)
				.padding(.top, 22)
				.padding(.bottom, 10)
			}
			ZStack(alignment: .bottomLeading) {
				if reader.webViewReady {
					ReaderWebView()
						.opacity(open ? 1 : 0)
				}
				if !open {
					VStack(alignment: .leading, spacing: 4) {
						Text("No message open").font(.system(size: 16, weight: .bold)).foregroundStyle(Color.ink)
						Text("Use j and k, or the arrows, to move through the list and Enter to open.")
							.font(.system(size: 13)).foregroundStyle(Color.ink2)
					}
					.padding(16)
					.background(RoundedRectangle(cornerRadius: 14).fill(Color.white.opacity(0.8)))
					.padding(20)
				}
			}
		}
		.frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
		.glassSheet(open ? .reader : .clear)
		.animation(.easeOut(duration: 0.35), value: open)
	}
}

// MARK: HUD

struct HUDView: View {
	@ObservedObject var hud: HUDState

	var body: some View {
		if hud.visible {
			VStack(alignment: .leading, spacing: 3) {
				row("launch → rows", hud.launchMs, budget: 400)
				row("open: data", hud.openDataMs, budget: 16)
				row("open: rendered", hud.openRenderedMs, budget: 50)
				row(hud.searchMode == .fast ? "search (fast)" : "search keystroke", hud.searchMs, budget: 30)
				row("view switch", hud.switchMs, budget: 100)
				HStack {
					Text("scroll").frame(width: 120, alignment: .leading)
					if let fps = hud.scrollFPS {
						Text(String(format: "%.0f fps, worst %.1f ms", fps, hud.scrollWorstMs ?? 0))
							.foregroundStyle(fps >= hud.displayHz * 0.97 ? Color.green : Color.orange)
					} else {
						Text("press B").foregroundStyle(.secondary)
					}
				}
			}
			.font(.system(size: 11, design: .monospaced))
			.foregroundStyle(Color.white)
			.padding(10)
			.background(RoundedRectangle(cornerRadius: 10).fill(Color.black.opacity(0.62)))
		}
	}

	private func row(_ label: String, _ value: Double?, budget: Double) -> some View {
		HStack {
			Text(label).frame(width: 120, alignment: .leading)
			if let value {
				Text(String(format: "%.1f ms", value))
					.foregroundStyle(value <= budget ? Color.green : Color.orange)
			} else {
				Text("–").foregroundStyle(.secondary)
			}
		}
	}
}
