// Compact model/harness pill badges and manual color/icon session markers shared by the drawer,
// inbox, and row context menus.
import BlimpKit
import SwiftUI

/// Compact harness/model capsule matching the Mac app's harness tints.
struct PillBadge: View {
    let pill: SessionPill

    var body: some View {
        Text(pill.text)
            .font(.caption2.weight(.medium))
            .foregroundStyle(foreground)
            .padding(.horizontal, 6)
            .padding(.vertical, 2)
            .background(background, in: Capsule())
            .lineLimit(1)
            .fixedSize()
    }

    private var tint: Color? {
        switch pill.harness.lowercased() {
        case "claude": Color(red: 0.85, green: 0.42, blue: 0.22)
        case "glm": Color(red: 0.08, green: 0.56, blue: 0.58)
        case "codex": Color(red: 0.14, green: 0.58, blue: 0.34)
        case "antigravity": Color(red: 0.44, green: 0.36, blue: 0.88)
        default: nil
        }
    }

    private var foreground: AnyShapeStyle {
        if let tint { AnyShapeStyle(tint) } else { AnyShapeStyle(.secondary) }
    }

    private var background: AnyShapeStyle {
        if let tint { AnyShapeStyle(tint.opacity(0.14)) } else { AnyShapeStyle(.quaternary) }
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
