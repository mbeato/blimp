// What a notification from blimpd carries for the app (blimpd's src/push/payload.ts): its session, whether it's an
// ask or a finish, and for a permission with buttons the wait's `at` with the pick and label Yes and No answer with.
// The phone's device token goes to blimpd as hex (POST /push/device).
import Foundation

public struct PushNote: Equatable, Sendable {
    public enum Kind: String, Sendable {
        case ask, finish, bot
    }

    public struct Choice: Equatable, Sendable {
        public let pick: Int
        public let label: String

        public init(pick: Int, label: String) {
            self.pick = pick
            self.label = label
        }
    }

    public let session: String?
    public let kind: Kind
    /// A permission's wait and its Yes and No, all three or none: blimpd sends none for a question, a plan or a
    /// risky command.
    public let at: Double?
    public let yes: Choice?
    public let no: Choice?
    public let workspace: String?
    public let channelId: String?
    public let postId: String?

    public init(
        session: String? = nil,
        kind: Kind,
        at: Double? = nil,
        yes: Choice? = nil,
        no: Choice? = nil,
        workspace: String? = nil,
        channelId: String? = nil,
        postId: String? = nil
    ) {
        self.session = session
        self.kind = kind
        self.at = at
        self.yes = yes
        self.no = no
        self.workspace = workspace
        self.channelId = channelId
        self.postId = postId
    }

    /// From a notification's userInfo; nil if it isn't one of blimpd's.
    public init?(_ info: [AnyHashable: Any]) {
        guard let kind = (info["kind"] as? String).flatMap(Kind.init(rawValue:)) else { return nil }
        self.kind = kind
        switch kind {
        case .ask, .finish:
            guard let session = info["session"] as? String, !session.isEmpty else { return nil }
            self.session = session
            self.workspace = Self.nonEmpty(info["workspace"])
            self.channelId = Self.nonEmpty(info["channelId"])
            self.postId = nil
            if let at = Self.number(info["at"]), let yes = Self.choice(info["yes"]), let no = Self.choice(info["no"]) {
                self.at = at
                self.yes = yes
                self.no = no
            } else {
                self.at = nil
                self.yes = nil
                self.no = nil
            }
        case .bot:
            guard let workspace = Self.nonEmpty(info["workspace"]),
                  let channelId = Self.nonEmpty(info["channelId"]) else { return nil }
            self.session = nil
            self.workspace = workspace
            self.channelId = channelId
            self.postId = Self.nonEmpty(info["postId"])
            self.at = nil
            self.yes = nil
            self.no = nil
        }
    }

    private static func nonEmpty(_ v: Any?) -> String? {
        guard let s = v as? String, !s.isEmpty else { return nil }
        return s
    }

    private static func number(_ v: Any?) -> Double? {
        if let d = v as? Double { return d }
        if let i = v as? Int { return Double(i) }
        return nil
    }

    private static func choice(_ v: Any?) -> Choice? {
        // Int(exactly:) is nil for 0.5, infinity or 1e30, where Int(_:) would crash the app on a malformed push.
        guard let d = v as? [AnyHashable: Any], let pick = number(d["pick"]).flatMap({ Int(exactly: $0) }), pick >= 0,
              let label = d["label"] as? String else { return nil }
        return Choice(pick: pick, label: label)
    }
}

public enum DeviceToken {
    /// The token as blimpd takes it: lowercase hex, two digits a byte.
    public static func hex(_ data: Data) -> String {
        let digits = Array("0123456789abcdef")
        return String(data.flatMap { [digits[Int($0 >> 4)], digits[Int($0 & 0x0f)]] })
    }
}
