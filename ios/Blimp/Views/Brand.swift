import SwiftUI
import UIKit

enum Brand {
    // Match the Mac workspace in both appearances.
    static let workspace = color(0xffffff, 0x202124)
    static let sidebar = color(0xf3f4f6, 0x18191c)
    static let panel = color(0xf4f5f7, 0x292b30)
    static let selection = color(0xe0e3e9, 0x303136)
    static let composer = color(0xffffff, 0x2b2c30)
    static let waiting = color(0x985900, 0xf2b84b)

    private static func color(_ light: Int, _ dark: Int) -> Color {
        Color(uiColor: UIColor { traits in
            let rgb = traits.userInterfaceStyle == .dark ? dark : light
            return UIColor(red: CGFloat(rgb >> 16) / 255, green: CGFloat((rgb >> 8) & 255) / 255,
                           blue: CGFloat(rgb & 255) / 255, alpha: 1)
        })
    }

    static let graphite = Color("LaunchGraphite")
}

/// A thin, lit horizon behind the airship. The first frame is the same solid graphite as iOS shows
/// at launch. Only the light fades in, so authentication and pairing never wait for the animation.
struct OpeningSky: View {
    let horizon: CGFloat
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var lit = false

    var body: some View {
        GeometryReader { proxy in
            let width = proxy.size.width
            let height = proxy.size.height
            let y = height * horizon
            ZStack(alignment: .top) {
                RadialGradient(colors: [.white.opacity(0.16), .white.opacity(0.045), .clear],
                               center: UnitPoint(x: 0.5, y: horizon), startRadius: 0, endRadius: width * 0.85)
                    .frame(width: width, height: height)
                Ellipse()
                    .fill(LinearGradient(colors: [Color(white: 0.035), Brand.graphite],
                                         startPoint: .top, endPoint: UnitPoint(x: 0.5, y: 0.18)))
                    .stroke(LinearGradient(colors: [.clear, .white.opacity(0.42), .clear],
                                           startPoint: UnitPoint(x: 0.34, y: 0.5), endPoint: UnitPoint(x: 0.66, y: 0.5)),
                            lineWidth: 0.7)
                    .frame(width: width * 3, height: height)
                    .offset(y: y)
            }
            .frame(width: width, height: height)
            .clipped()
            .opacity(lit ? 1 : 0)
            .onAppear {
                withAnimation(reduceMotion ? nil : .easeOut(duration: 0.55)) { lit = true }
            }
        }
        .background(Brand.graphite)
        .ignoresSafeArea()
        .accessibilityHidden(true)
    }
}

/// The asset's intrinsic size also sets the launch image size.
struct OpeningMark: View {
    var body: some View {
        VStack(spacing: 8) {
            Image("BlimpGlyphOnDark")
                .accessibilityHidden(true)
                .drift(2, every: 5)
            Text(verbatim: "blimp")
                .font(.system(size: 32, weight: .semibold, design: .rounded))
                .tracking(-1)
                .foregroundStyle(.white)
        }
    }
}

struct BlimpMark: View {
    var width: CGFloat

    var body: some View {
        Image("BlimpGlyph")
            .resizable()
            .aspectRatio(contentMode: .fit)
            .frame(width: width)
            .accessibilityHidden(true)
    }
}

/// An empty inbox's picture: the blimp drifting over a dashed flight path.
struct FlightPath: View {
    var body: some View {
        ZStack {
            Path { p in
                p.move(to: CGPoint(x: 0, y: 70))
                p.addQuadCurve(to: CGPoint(x: 220, y: 70), control: CGPoint(x: 110, y: -10))
            }
            .stroke(.tertiary, style: StrokeStyle(lineWidth: 1.5, lineCap: .round, dash: [5, 6]))
            .frame(width: 220, height: 80)
            .offset(y: 24)
            BlimpMark(width: 130).drift(4, every: 4)
        }
        .frame(height: 120)
    }
}

/// Moves its content up and down by `distance` points, once every `period` seconds. Still with Reduce Motion, with
/// the -noAnimations launch flag, or for a distance of 0.
private struct Drift: ViewModifier {
    var distance: CGFloat
    var period: Double
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var up = false

    /// Read once at launch, as BlimpApp does.
    private static let testsStill = UserDefaults.standard.bool(forKey: "noAnimations")

    private var still: Bool { reduceMotion || distance == 0 || Self.testsStill }

    func body(content: Content) -> some View {
        content
            .offset(y: still ? 0 : (up ? -distance : distance))
            .animation(still ? nil : .easeInOut(duration: period / 2).repeatForever(autoreverses: true), value: up)
            .onAppear { if !still { up = true } }
    }
}

extension View {
    func drift(_ distance: CGFloat, every period: Double) -> some View {
        modifier(Drift(distance: distance, period: period))
    }
}
