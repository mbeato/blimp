// Which session is on what (Session.work), and a turn stopped on a usage limit (Session.limit): the words a row
// shows for its branch, its pull request, the limit and where it is, the same as the Mac's (app/src/lib/work.ts for
// the branch and the pull request, app/src/lib/home.ts for the limit and the place).
import Foundation

public enum WorkText {
    /// The row's caption: the branch, as blimpd found it.
    public static func branch(_ s: Session) -> String? {
        guard let b = s.work?.branch, !b.isEmpty else { return nil }
        return b
    }

    /// "On branch feat-x (worktree)"
    public static func branchLine(_ s: Session) -> String? {
        branch(s).map { "On branch \($0)" + (s.work?.worktree == true ? " (worktree)" : "") }
    }

    /// Its first open pull request, else its first (blimpd lists them newest first): "PR #14 · checks fail ·
    /// review waits", "PR #14 merged", "PR #14 closed". A word gh says that this app doesn't know adds nothing. nil: none.
    public static func pr(_ s: Session) -> String? {
        let prs = s.work?.prs ?? []
        guard let p = prs.first(where: { $0.state.lowercased() == "open" }) ?? prs.first else { return nil }
        let head = "PR #\(p.number)"
        switch p.state.lowercased() {
        case "merged": return head + " merged"
        case "closed": return head + " closed"
        default:
            let checks = p.checks.flatMap { ["pass": "checks pass", "fail": "checks fail", "pending": "checks running"][$0] }
            let review = p.review.flatMap { ["required": "review waits", "approved": "approved", "changes": "changes asked"][$0] }
            return ([head, checks, review, p.conflict == true ? "conflicts" : nil] as [String?]).compactMap { $0 }.joined(separator: " · ")
        }
    }

    /// A turn stopped on a usage limit: "resumes 14:05", "limit reset at 14:05" once that's past, or "stopped by a
    /// limit" with no time. The clock in `zone`, with the day ("Dec 10 13:00") when it isn't today there. Times in ms.
    public static func limit(_ l: Limit, now: Double, zone: TimeZone = .current) -> String {
        guard let until = l.until else { return "stopped by a limit" }
        let at = clock(until, now: now, zone: zone)
        return until > now ? "resumes " + at : "limit reset at " + at
    }

    /// Where a session is, for a line outside its project: "web · feat-x", named by its repo's main folder when
    /// it's in a linked worktree (work.main), else its checkout's top folder, else its folder; the branch only when
    /// it has one; "Assistant" for the assistant's own session.
    public static func place(_ s: Session) -> String {
        let project = s.assistant == true ? "Assistant" : Drawer.name(of: s.work?.main ?? s.work?.root ?? s.dir)
        return branch(s).map { project + " · " + $0 } ?? project
    }

    // "14:05", or "Dec 10 13:00" on another day than now's, in zone.
    private static func clock(_ ms: Double, now: Double, zone: TimeZone) -> String {
        var calendar = Calendar(identifier: .gregorian)
        calendar.timeZone = zone
        let date = Date(timeIntervalSince1970: ms / 1000)
        let f = DateFormatter()
        f.calendar = calendar
        f.locale = Locale(identifier: "en_US_POSIX")
        f.timeZone = zone
        f.dateFormat = calendar.isDate(date, inSameDayAs: Date(timeIntervalSince1970: now / 1000)) ? "HH:mm" : "MMM d HH:mm"
        return f.string(from: date)
    }
}
