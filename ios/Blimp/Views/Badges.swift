// Compact model/harness pill badges and manual color/icon session markers shared by the drawer,
// inbox, and row context menus.
import BlimpKit
import Foundation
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

    private var overlaps: [SessionOverlap]? {
        if case .running(let s) = item { return s.overlaps }
        return nil
    }

    var body: some View {
        let overlapBadge = OverlapText.badgeLabel(overlaps)
        HStack(spacing: 6) {
            if let pill {
                PillBadge(pill: pill)
            }
            if let overlapBadge {
                OverlapBadge(label: overlapBadge, isConflict: overlapBadge == "Conflict")
            }
            if pill != nil || overlapBadge != nil {
                Spacer(minLength: 0)
            }
            Text(age).monospacedDigit().layoutPriority(1)
        }
        .font(.caption)
        .foregroundStyle(.secondary)
        .lineLimit(1)
    }
}

/// Compact Conflict/Overlap capsule shown on a session row only when sibling overlaps exist.
struct OverlapBadge: View {
    let label: String
    let isConflict: Bool

    var body: some View {
        let tint: Color = isConflict ? .red : .orange
        Text(label)
            .font(.caption2.weight(.semibold))
            .foregroundStyle(tint)
            .padding(.horizontal, 6)
            .padding(.vertical, 2)
            .background(tint.opacity(0.14), in: Capsule())
            .lineLimit(1)
            .accessibilityLabel(isConflict ? "Merge conflict with sibling session" : "File overlap with sibling session")
    }
}

/// Compact harness/model capsule matching the Mac app's harness tints.
struct PillBadge: View {
    let pill: SessionPill

    var body: some View {
        HStack(spacing: 3) {
            if HarnessLogo.supports(pill.harness) {
                HarnessLogo(harness: pill.harness)
            }
            Text(Self.shortText(for: pill))
        }
        .font(.caption2.weight(.medium))
        .foregroundStyle(foreground)
        .padding(.horizontal, 6)
        .padding(.vertical, 2)
        .background(background, in: Capsule())
        .lineLimit(1)
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(pill.text)
    }

    static func shortText(for pill: SessionPill) -> String {
        switch pill.harness.lowercased() {
        case "claude", "antigravity", "codex":
            guard let range = pill.text.range(of: " · ") else { return pill.text }
            let rest = pill.text[range.upperBound...].trimmingCharacters(in: .whitespacesAndNewlines)
            return rest.isEmpty ? pill.text : rest
        default:
            return pill.text
        }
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

/// Crisp 11x11 vector logo for a session harness, tinted via the parent's foregroundStyle.
struct HarnessLogo: View {
    let harness: String

    static func supports(_ harness: String) -> Bool {
        switch harness.lowercased() {
        case "claude", "antigravity", "codex", "glm", "shell", "run": true
        default: false
        }
    }

    var body: some View {
        Group {
            switch harness.lowercased() {
            case "claude":
                ZStack {
                    ClaudeBurstShape()
                        .stroke(.foreground, style: StrokeStyle(lineWidth: 11.0 * 1.55 / 16.0, lineCap: .round))
                    Circle()
                        .fill(.foreground)
                        .frame(width: 11.0 * 4.4 / 16.0, height: 11.0 * 4.4 / 16.0)
                }
            case "antigravity":
                GeminiStarShape()
                    .fill(.foreground)
            case "codex":
                OpenAIKnotShape()
                    .stroke(.foreground, style: StrokeStyle(lineWidth: 11.0 * 1.25 / 16.0, lineCap: .round, lineJoin: .round))
            case "glm":
                GlmZShape()
                    .stroke(.foreground, style: StrokeStyle(lineWidth: 11.0 * 1.85 / 16.0, lineCap: .round, lineJoin: .round))
            case "shell", "run":
                Image(systemName: "terminal")
                    .font(.system(size: 9.5, weight: .semibold))
            default:
                EmptyView()
            }
        }
        .frame(width: 11, height: 11)
        .accessibilityHidden(true)
    }
}

private func logoPoint(_ x: Double, _ y: Double, in rect: CGRect) -> CGPoint {
    CGPoint(
        x: Double(rect.minX) + Double(rect.width) * (x / 16.0),
        y: Double(rect.minY) + Double(rect.height) * (y / 16.0)
    )
}

private struct ClaudeBurstShape: Shape {
    func path(in rect: CGRect) -> Path {
        var p = Path()
        p.move(to: logoPoint(8, 1.5, in: rect))
        p.addLine(to: logoPoint(8, 14.5, in: rect))
        p.move(to: logoPoint(1.5, 8, in: rect))
        p.addLine(to: logoPoint(14.5, 8, in: rect))
        p.move(to: logoPoint(3.55, 3.55, in: rect))
        p.addLine(to: logoPoint(12.45, 12.45, in: rect))
        p.move(to: logoPoint(12.45, 3.55, in: rect))
        p.addLine(to: logoPoint(3.55, 12.45, in: rect))
        return p
    }
}

private struct GeminiStarShape: Shape {
    func path(in rect: CGRect) -> Path {
        var p = Path()
        p.move(to: logoPoint(8, 1.2, in: rect))
        p.addCurve(to: logoPoint(14.8, 8, in: rect), control1: logoPoint(8, 4.95, in: rect), control2: logoPoint(11.05, 8, in: rect))
        p.addCurve(to: logoPoint(8, 14.8, in: rect), control1: logoPoint(11.05, 8, in: rect), control2: logoPoint(8, 11.05, in: rect))
        p.addCurve(to: logoPoint(1.2, 8, in: rect), control1: logoPoint(8, 11.05, in: rect), control2: logoPoint(4.95, 8, in: rect))
        p.addCurve(to: logoPoint(8, 1.2, in: rect), control1: logoPoint(4.95, 8, in: rect), control2: logoPoint(8, 4.95, in: rect))
        p.closeSubpath()
        return p
    }
}

private struct OpenAIKnotShape: Shape {
    func path(in rect: CGRect) -> Path {
        let a = 1.75
        let b = a / 3.0.squareRoot()
        let r = 2.30
        let h = 4.30
        let cx = a - r
        let cy = -h
        let sweep = -197.7 * .pi / 180.0

        var p = Path()
        for i in 0..<6 {
            let rot = Double(i) * .pi / 3.0
            let cosR = cos(rot)
            let sinR = sin(rot)
            func rotPt(_ x: Double, _ y: Double) -> CGPoint {
                logoPoint(8.0 + x * cosR - y * sinR, 8.0 + x * sinR + y * cosR, in: rect)
            }

            p.move(to: rotPt(a, b))
            p.addLine(to: rotPt(a, -h))

            let rcx = 8.0 + cx * cosR - cy * sinR
            let rcy = 8.0 + cx * sinR + cy * cosR
            let segStep = sweep / 2.0
            let k = (4.0 / 3.0) * tan(segStep / 4.0)
            for s in 0..<2 {
                let t0 = rot + Double(s) * segStep
                let t1 = t0 + segStep
                let x0 = rcx + r * cos(t0)
                let y0 = rcy + r * sin(t0)
                let x1 = rcx + r * cos(t1)
                let y1 = rcy + r * sin(t1)
                let c1 = logoPoint(x0 - k * r * sin(t0), y0 + k * r * cos(t0), in: rect)
                let c2 = logoPoint(x1 + k * r * sin(t1), y1 - k * r * cos(t1), in: rect)
                p.addCurve(to: logoPoint(x1, y1, in: rect), control1: c1, control2: c2)
            }
        }
        return p
    }
}

private struct GlmZShape: Shape {
    func path(in rect: CGRect) -> Path {
        var p = Path()
        p.move(to: logoPoint(3.25, 3.25, in: rect))
        p.addLine(to: logoPoint(12.75, 3.25, in: rect))
        p.addLine(to: logoPoint(3.25, 12.75, in: rect))
        p.addLine(to: logoPoint(12.75, 12.75, in: rect))
        return p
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
