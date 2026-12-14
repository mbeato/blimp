// The slim bar at the top while the events link isn't up: "Connecting…" the first time, "Reconnecting…"
// after, why it can't reach blimpd, and when that's most likely Tailscale being off, a button to open it.
// Up, it shows only when blimpd is older than this app.
// The blimp bobs beside "Connecting…" (still when offline).
import BlimpKit
import SwiftUI

struct ConnectionBar: View {
    @Environment(Store.self) private var store
    @Environment(\.openURL) private var openURL

    /// Tailscale's own link; unchecked on a device, so a refusal falls back to its App Store page.
    private static let tailscale = URL(string: "tailscale://")!
    private static let appStore = URL(string: "https://apps.apple.com/app/id1470499037")!
    private static let appVersion = Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String

    var body: some View {
        if let text {
            HStack(spacing: 10) {
                if case .connecting = store.connection {
                    BlimpMark(width: 24).drift(3, every: 2)
                } else if offline {
                    BlimpMark(width: 24)
                }
                Text(text).font(.footnote)
                if offline && store.tailnetOff {
                    Button("Open Tailscale", action: openTailscale)
                        .font(.footnote.weight(.semibold))
                        .accessibilityIdentifier("openTailscale")
                }
            }
            .frame(maxWidth: .infinity)
            .padding(.vertical, 6)
            .background(Brand.sidebar)
            .overlay(alignment: .bottom) { Divider() }
        }
    }

    private var offline: Bool {
        if case .offline = store.connection { return true }
        return false
    }

    private var text: String? {
        switch store.connection {
        case .online: LinkText.behind(server: store.serverVersion, app: Self.appVersion)
        case .unauthorized: nil
        case .connecting: LinkText.connecting(everOnline: store.everOnline)
        case .offline(let reason): reason
        }
    }

    private func openTailscale() {
        let fallback = openURL, page = Self.appStore
        openURL(Self.tailscale) { opened in
            if !opened { fallback(page) }
        }
    }
}
