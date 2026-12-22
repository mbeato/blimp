// Pure helpers for in-chat model/effort switching and shared MCP integrations
// (mirrors app/src/components/ModelPicker.tsx, EffortPicker.tsx, and IntegrationsSection.tsx).
import Foundation

public enum SwitchHelper {
    public static let defaultEfforts: [String] = ["low", "medium", "high", "xhigh", "max"]
    public static let allEfforts: [String] = ["low", "medium", "high", "xhigh", "max", "ultra", "persistent"]

    private static let claudeFamilies = ["fable", "opus", "sonnet", "haiku"]
    private static let agyTiers = ["-low", "-medium", "-high", "-xhigh"]

    /// Normalized switch harness id (`"antigravity"`, `"codex"`, `"glm"`, or `"claude"`).
    public static func harness(for session: Session) -> String {
        if let h = session.harness, h == "antigravity" || h == "glm" || h == "claude" || h == "codex" {
            return h
        }
        if session.kind == "antigravity" { return "antigravity" }
        if session.kind == "claude-glm" { return "glm" }
        if session.kind == "codex" { return "codex" }
        return "claude"
    }

    /// Harness family for switching (`"glm"` shares the `"claude"` family for in-place switches).
    public static func harnessFamily(_ harness: String) -> String {
        harness == "glm" ? "claude" : harness
    }

    /// True when switching to `targetHarness` from `currentHarness` requires a cross-family handoff.
    public static func viaHandoff(currentHarness: String, targetHarness: String, hasMessages: Bool) -> Bool {
        hasMessages && harnessFamily(currentHarness) != harnessFamily(targetHarness)
    }

    /// Orders model groups with `currentHarness` first, preserving relative order of the rest.
    public static func orderGroups(_ groups: [SwitchModelGroup], currentHarness: String) -> [SwitchModelGroup] {
        groups.filter { $0.harness == currentHarness } + groups.filter { $0.harness != currentHarness }
    }

    /// True when `option` matches `session`'s active kind and model (falling back to pill text).
    public static func isOptionActive(session: Session, label: String, option: SwitchModelOption) -> Bool {
        if session.kind != option.kind { return false }
        guard let rawTarget = option.model, !rawTarget.isEmpty else { return true }
        if let rawCurrent = session.model?.trimmingCharacters(in: .whitespacesAndNewlines), !rawCurrent.isEmpty {
            return matchesModel(current: rawCurrent, target: rawTarget, kind: option.kind, harness: session.harness)
        }
        let pillText = session.pill?.text ?? label
        return !pillText.isEmpty && pillText == option.pill
    }

    private static func matchesModel(current: String, target: String, kind: String, harness: String?) -> Bool {
        let cur = current.lowercased()
        let tgt = target.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        if cur.isEmpty || tgt.isEmpty { return false }
        if cur == tgt { return true }
        if harness == "claude" || kind == "claude" {
            let clean = cur.replacingOccurrences(of: #"(-\d{8})?(\[1m\])?$"#, with: "", options: .regularExpression)
            if tgt.hasPrefix("claude-") || clean == "claude-opus-5-6" || clean == "claude-sonnet-5-6" {
                return clean == tgt
            }
            let curShort = claudeFamilies.first { clean.contains($0) } ?? String(clean.prefix(24))
            let targetShort = claudeFamilies.first { tgt.contains($0) } ?? String(tgt.prefix(24))
            return curShort == targetShort
        }
        if harness == "antigravity" || kind == "antigravity" {
            return stripAgyTier(cur) == stripAgyTier(tgt)
        }
        if harness == "codex" || kind == "codex" {
            let norm: (String) -> String = { String($0.filter { !$0.isWhitespace && $0 != "-" }) }
            return norm(cur) == norm(tgt)
        }
        return false
    }

    private static func stripAgyTier(_ id: String) -> String {
        for tier in agyTiers where id.hasSuffix(tier) {
            let base = String(id.dropLast(tier.count))
            return base.hasSuffix("-tiered") ? String(base.dropLast("-tiered".count)) : base
        }
        return id
    }

    /// Supported effort levels for `session`: prefers active option's `efforts`, then `response.efforts[harness]`,
    /// or `defaultEfforts` when talking to an older server without `efforts` (`[]` for GLM).
    public static func effortOptions(response: SwitchModelsResponse?, session: Session, label: String) -> [String] {
        let curHarness = harness(for: session)
        if curHarness == "glm" { return [] }
        if let groups = response?.groups {
            let activeLabel = label.isEmpty ? (session.pill?.text ?? "") : label
            for group in groups {
                for opt in group.options {
                    if isOptionActive(session: session, label: activeLabel, option: opt),
                       let efforts = opt.efforts, !efforts.isEmpty {
                        return efforts
                    }
                }
            }
        }
        if let effortsMap = response?.efforts {
            return effortsMap[curHarness] ?? []
        }
        if curHarness == "claude" || curHarness == "antigravity" || curHarness == "codex" {
            return defaultEfforts
        }
        return []
    }

    /// Plain short menu label for an effort level (`"Low"`, `"Extra high"`, `"Ultra"`, …).
    public static func effortMenuLabel(_ level: String) -> String {
        let s = level.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        switch s {
        case "low": return "Low"
        case "medium": return "Medium"
        case "high": return "High"
        case "xhigh": return "Extra high"
        case "max": return "Max"
        case "ultra": return "Ultra"
        case "persistent": return "Persistent"
        default:
            guard let first = s.first else { return "" }
            return first.uppercased() + String(s.dropFirst())
        }
    }

    /// Splits a single-line command arguments string into tokens, respecting single/double quotes and backslash escapes.
    public static func parseArgs(_ text: String) -> [String] {
        let chars = Array(text)
        var out: [String] = []
        var cur = ""
        var inToken = false
        var quote: Character? = nil
        var i = 0

        while i < chars.count {
            let ch = chars[i]
            if quote == "'" {
                if ch == "'" {
                    quote = nil
                } else {
                    cur.append(ch)
                }
                i += 1
                continue
            }
            if quote == "\"" {
                if ch == "\"" {
                    quote = nil
                } else if ch == "\\", i + 1 < chars.count, chars[i + 1] == "\"" || chars[i + 1] == "\\" {
                    i += 1
                    cur.append(chars[i])
                } else {
                    cur.append(ch)
                }
                i += 1
                continue
            }
            if ch.isWhitespace {
                if inToken {
                    out.append(cur)
                    cur = ""
                    inToken = false
                }
                i += 1
                continue
            }
            inToken = true
            if ch == "'" || ch == "\"" {
                quote = ch
            } else if ch == "\\", i + 1 < chars.count {
                i += 1
                cur.append(chars[i])
            } else {
                cur.append(ch)
            }
            i += 1
        }
        if inToken {
            out.append(cur)
        }
        return out
    }

    /// Formats command arguments into a single line that round-trips cleanly through `parseArgs(_:)`.
    public static func formatArgs(_ args: [String]) -> String {
        args.map { arg in
            if arg.isEmpty || arg.contains(where: { $0.isWhitespace || $0 == "\"" || $0 == "'" || $0 == "\\" }) {
                let escaped = arg
                    .replacingOccurrences(of: "\\", with: "\\\\")
                    .replacingOccurrences(of: "\"", with: "\\\"")
                return "\"\(escaped)\""
            }
            return arg
        }.joined(separator: " ")
    }

    /// Formats a live MCP integration test result (`"Connected — 1 tool"` / `"Connected — 14 tools"`, or error message).
    public static func formatTestSummary(_ result: IntegrationTestResult) -> String {
        if result.ok {
            let count = result.tools ?? 0
            return "Connected — \(count) \(count == 1 ? "tool" : "tools")"
        }
        if let err = result.error, !err.isEmpty {
            return err
        }
        return "Connection test failed"
    }

    /// Builds a write-only `IntegrationInput` payload, omitting blank optional secrets so saved ones stay intact.
    public static func buildIntegrationInput(
        kind: String,
        enabled: Bool,
        url: String,
        bearerToken: String,
        clearBearerToken: Bool,
        existingHeaderNames: [String],
        removedHeaders: Set<String>,
        newHeaders: [(String, String)],
        command: String,
        argsText: String,
        existingEnvNames: [String],
        removedEnv: Set<String>,
        newEnv: [(String, String)]
    ) -> IntegrationInput {
        if kind == "http" {
            let kv = collectKeyValues(newHeaders)
            let token = bearerToken.trimmingCharacters(in: .whitespacesAndNewlines)
            let remove = orderedRemovals(existing: existingHeaderNames, removed: removedHeaders, overwritten: kv)
            return IntegrationInput(
                kind: "http",
                enabled: enabled,
                url: url.trimmingCharacters(in: .whitespacesAndNewlines),
                bearerToken: clearBearerToken || token.isEmpty ? nil : token,
                clearBearerToken: clearBearerToken ? true : nil,
                headers: kv.isEmpty ? nil : kv,
                removeHeaders: remove.isEmpty ? nil : remove
            )
        }

        let kv = collectKeyValues(newEnv)
        let args = parseArgs(argsText)
        let remove = orderedRemovals(existing: existingEnvNames, removed: removedEnv, overwritten: kv)
        return IntegrationInput(
            kind: kind,
            enabled: enabled,
            command: command.trimmingCharacters(in: .whitespacesAndNewlines),
            args: args.isEmpty ? nil : args,
            env: kv.isEmpty ? nil : kv,
            removeEnv: remove.isEmpty ? nil : remove
        )
    }

    private static func collectKeyValues(_ rows: [(String, String)]) -> [String: String] {
        var map: [String: String] = [:]
        for (rawName, value) in rows {
            let name = rawName.trimmingCharacters(in: .whitespacesAndNewlines)
            guard !name.isEmpty, !value.isEmpty else { continue }
            map[name] = value
        }
        return map
    }

    private static func orderedRemovals(existing: [String], removed: Set<String>, overwritten: [String: String]) -> [String] {
        let existingSet = Set(existing)
        let fromExisting = existing.filter { removed.contains($0) && overwritten[$0] == nil }
        let extra = removed.filter { !existingSet.contains($0) && overwritten[$0] == nil }.sorted()
        return fromExisting + extra
    }
}
