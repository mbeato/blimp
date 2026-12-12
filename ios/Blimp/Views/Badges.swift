// Session details and manual color/icon markers shared by the drawer, inbox, and row menus.
import BlimpKit
import SwiftUI

/// Keep a long model name out of the title and leave the time legible on narrow screens.
struct SessionDetails: View {
    let item: DrawerRow.Item
    let age: String

    private var pill: SessionPill? {
        switch item {
        case .running(let s): s.pill
        case .past(let c): c.pill
        }
    }

    var body: some View {
        HStack(spacing: 6) {
            if let pill {
                Text(pill.text).fontWeight(.medium)
                Spacer(minLength: 0)
            }
            Text(age).monospacedDigit().layoutPriority(1)
        }
        .font(.caption)
        .foregroundStyle(.secondary)
        .lineLimit(1)
    }
}

/// Manual color dot or SF Symbol marker on a session or past conversation.
struct MarkerBadge: View {
    let marker: SessionMarker

    var body: some View {
        Group {
            if marker.kind == "color" {
                Circle()
                    .fill(Self.color(for: marker.value))
                    .frame(width: 8, height: 8)
            } else if marker.kind == "icon" {
                Image(systemName: Self.symbol(for: marker.value))
                    .font(.caption2)
                    .foregroundStyle(.secondary)
            }
        }
        .accessibilityHidden(true)
    }

    static func color(for value: String) -> Color {
        switch value {
        case "red": .red
        case "orange": .orange
        case "yellow": .yellow
        case "green": .green
        case "blue": .blue
        case "purple": .purple
        default: .secondary
        }
    }

    static func symbol(for value: String) -> String {
        switch value {
        case "star": "star.fill"
        case "bolt": "bolt.fill"
        case "bug": "ladybug.fill"
        case "lock": "lock.fill"
        case "flask": "flask.fill"
        case "palette": "paintpalette.fill"
        case "rocket": "flame.fill"
        case "pin": "pin.fill"
        default: "tag.fill"
        }
    }
}

/// Reusable context-menu submenu to set or clear a session's color dot or icon marker.
struct MarkerMenu: View {
    let current: SessionMarker?
    let onSet: (SessionMarker) -> Void
    let onClear: () -> Void

    var body: some View {
        Menu("Marker", systemImage: "tag") {
            Section("Color") {
                ForEach(SessionMarker.colors, id: \.self) { color in
                    let target = SessionMarker(kind: "color", value: color)
                    let selected = current == target
                    Button {
                        onSet(target)
                    } label: {
                        Label(color.capitalized, systemImage: selected ? "checkmark.circle.fill" : "circle.fill")
                    }
                    .tint(MarkerBadge.color(for: color))
                }
            }
            Section("Icon") {
                ForEach(SessionMarker.icons, id: \.self) { icon in
                    let target = SessionMarker(kind: "icon", value: icon)
                    let selected = current == target
                    Button {
                        onSet(target)
                    } label: {
                        Label(icon.capitalized, systemImage: selected ? "checkmark" : MarkerBadge.symbol(for: icon))
                    }
                }
            }
            if current != nil {
                Divider()
                Button("Clear marker", systemImage: "xmark.circle", role: .destructive, action: onClear)
            }
        }
    }
}
