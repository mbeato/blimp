import { describe, expect, test } from "bun:test";
import type { Session } from "./api";
import { earlier, folderSessions, hasState, isAntigravity, isChatable, isClaude, lastActivity, listItems, moveItem, pickSession, sessionReference, sessionTitle, tildify } from "./sessions";

const s = (name: string, dir: string, created: number, extra: Partial<Session> = {}): Session => ({
  name,
  kind: "claude",
  pid: 1,
  clients: 0,
  created,
  dir,
  cmd: "claude",
  title: name,
  status: "idle",
  state: "done",
  ...extra,
});

// Pasted into another session, its Claude can read this one's conversation and message it.
test("sessionReference", () => {
  const claude = s("blimp-3f2a", "/home/u/blimp", 1, { title: "Fix scroll lag", sessionId: "abc", transcript: "/home/u/.claude/projects/-home-u-blimp/abc.jsonl" });
  expect(sessionReference(claude)).toBe(
    'Another blimp session: "Fix scroll lag" (blimp-3f2a), in /home/u/blimp.\n' +
      "Its conversation so far (JSONL): /home/u/.claude/projects/-home-u-blimp/abc.jsonl\n" +
      'To send it a message: blimpd send blimp-3f2a "<message>"',
  );
  // Before its first message: no transcript yet, but once sessionId exists it takes messages.
  expect(sessionReference({ ...claude, transcript: undefined })).toBe('Another blimp session: "Fix scroll lag" (blimp-3f2a), in /home/u/blimp.\nTo send it a message: blimpd send blimp-3f2a "<message>"');
  // A fresh Claude session without sessionId yet does not advertise blimpd send (chatsocket refuses it).
  expect(sessionReference({ ...claude, sessionId: undefined, transcript: undefined, chat: true })).toBe('Another blimp session: "Fix scroll lag" (blimp-3f2a), in /home/u/blimp.');
  expect(sessionReference(s("blimp-sh", "/srv/x", 1, { kind: "shell" }))).toBe("Another blimp session: blimp-sh, in /srv/x.");
  // Codex and Antigravity sessions also expose blimpd read / blimpd send references
  const agy = s("agy-1", "/home/u/blimp", 1, { kind: "antigravity", harness: "antigravity", chat: true, title: "Fix sync", sessionId: "agy-uuid" });
  expect(isChatable(agy)).toBe(true);
  expect(sessionReference(agy)).toBe(
    'Another blimp session: "Fix sync" (agy-1), in /home/u/blimp.\n' +
      "To read its conversation: blimpd read agy-1\n" +
      'To send it a message: blimpd send agy-1 "<message>"',
  );
  const cx = s("cx-1", "/home/u/blimp", 1, { kind: "codex", harness: "codex", chat: true, title: "cx-1" });
  expect(isChatable(cx)).toBe(true);
  expect(sessionReference(cx)).toBe('Another blimp session: cx-1, in /home/u/blimp.\nTo send it a message: blimpd send cx-1 "<message>"');
  expect(isChatable(s("sh-1", "/srv/x", 1, { kind: "shell" }))).toBe(false);
});

test("tildify", () => {
  expect(tildify("/home/u", "/home/u")).toBe("~");
  expect(tildify("/home/u/blimp", "/home/u")).toBe("~/blimp");
  expect(tildify("/home/user2/x", "/home/u")).toBe("/home/user2/x");
  expect(tildify("/srv/x", "")).toBe("/srv/x");
});

test("folder sessions: exactly this folder (not subfolders), newest first", () => {
  const list = [s("a", "/p", 1), s("b", "/p/sub", 3), s("c", "/p", 2), s("d", "/q", 4)];
  expect(folderSessions(list, "/p").map((x) => x.name)).toEqual(["c", "a"]);
  expect(folderSessions([], "/p")).toEqual([]);
});

test("list: newest first; a split group sits where its newest session is, in its own order", () => {
  const listed = folderSessions([s("a", "/p", 1), s("b", "/p", 2), s("c", "/p", 3), s("d", "/p", 4), s("e", "/p", 5)], "/p");
  const names = (items: ReturnType<typeof listItems>) => items.map((i) => (Array.isArray(i) ? i.map((x) => x.name) : i.name));
  const by = (...n: string[]) => n.map((x) => listed.find((y) => y.name === x)!);
  expect(names(listItems(listed, []))).toEqual(["e", "d", "c", "b", "a"]);
  // An old pair doesn't jump above newer sessions; its left-to-right order stays.
  expect(names(listItems(listed, [by("a", "c")]))).toEqual(["e", "d", ["a", "c"], "b"]);
  expect(names(listItems(listed, [by("b", "a"), by("e", "d")]))).toEqual([["e", "d"], "c", ["b", "a"]]);
});

describe("the order rows are dragged into", () => {
  const listed = folderSessions([s("a", "/p", 1), s("b", "/p", 2), s("c", "/p", 3), s("d", "/p", 4), s("e", "/p", 5)], "/p");
  const names = (items: ReturnType<typeof listItems>) => items.map((i) => (Array.isArray(i) ? i.map((x) => x.name) : i.name));
  const by = (...n: string[]) => n.map((x) => listed.find((y) => y.name === x)!);

  test("a row dragged up or down lands in the gap it was let go in", () => {
    const items = listItems(listed, []);
    // e d c b a: a (row 4) to the top, then e (row 0) to the gap before a's old place.
    expect(moveItem(items, 4, 0)).toEqual(["a", "e", "d", "c", "b"]);
    expect(moveItem(items, 0, 4)).toEqual(["d", "c", "b", "e", "a"]);
    expect(moveItem(items, 1, 5)).toEqual(["e", "c", "b", "a", "d"]);
    // Let go where it was (the gap above or below itself): nothing moves.
    expect(moveItem(items, 2, 2)).toEqual(["e", "d", "c", "b", "a"]);
    expect(moveItem(items, 2, 3)).toEqual(["e", "d", "c", "b", "a"]);
  });

  test("the list follows the saved order", () => {
    expect(names(listItems(listed, [], ["a", "e", "d", "c", "b"]))).toEqual(["a", "e", "d", "c", "b"]);
  });

  test("a group moves as one, in its split order, and the order keeps it together", () => {
    const groups = [by("b", "d")];
    const items = listItems(listed, groups);
    expect(names(items)).toEqual(["e", ["b", "d"], "c", "a"]);
    const order = moveItem(items, 1, 4);
    expect(order).toEqual(["e", "c", "a", "b", "d"]);
    expect(names(listItems(listed, groups, order))).toEqual(["e", "c", "a", ["b", "d"]]);
    // The pair split up: its sessions stay where the group was.
    expect(names(listItems(listed, [], order))).toEqual(["e", "c", "a", "b", "d"]);
    // A new group sits where its first session in the order is.
    expect(names(listItems(listed, [by("d", "e")], order))).toEqual([["d", "e"], "c", "a", "b"]);
  });

  test("sessions the order doesn't know keep their newest-first place: a new one goes on top", () => {
    const order = ["a", "c", "e"];
    const withNew = folderSessions([...listed, s("f", "/p", 6)], "/p");
    expect(names(listItems(withNew, [], order))).toEqual(["f", "a", "d", "c", "b", "e"]);
  });

  test("ended sessions drop out; the others keep their order", () => {
    const order = ["a", "e", "x", "d", "c", "b"];
    const left = listed.filter((x) => x.name !== "d");
    expect(names(listItems(left, [], order))).toEqual(["a", "e", "c", "b"]);
    expect(moveItem(listItems(left, [], order), 3, 0)).toEqual(["b", "a", "e", "c"]);
  });
});

test("earlier leaves out conversations a running session has open", () => {
  const convs = [
    { sessionId: "x", title: "X", updatedAt: 2 },
    { sessionId: "y", title: "Y", updatedAt: 1 },
  ];
  expect(earlier(convs, [s("a", "/p", 1, { sessionId: "x" }), s("b", "/p", 2)])).toEqual([convs[1]]);
});

test("the pane shows the session waiting longest, else the newest", () => {
  const list = folderSessions([s("a", "/p", 1), s("b", "/p", 2), s("c", "/p", 3)], "/p");
  expect(pickSession(list)?.name).toBe("c");
  const w = [s("a", "/p", 1, { state: "waiting", stateSince: 50 }), s("b", "/p", 2, { state: "waiting", stateSince: 10 })];
  expect(pickSession(w)?.name).toBe("b");
  expect(pickSession([])).toBeUndefined();
});

test("last activity falls back from updatedAt to stateSince to created", () => {
  expect(lastActivity(s("a", "/", 5, { updatedAt: 9000, stateSince: 8000 }))).toBe(9000);
  expect(lastActivity(s("a", "/", 5, { stateSince: 8000 }))).toBe(8000);
  expect(lastActivity(s("a", "/", 5))).toBe(5000);
});

test("kinds: Claude, GLM and Codex show conversation titles and state; others are plain", () => {
  const of = (kind: string) => s("web-1", "/w", 1, { kind, title: "Fix the build" });
  expect(["claude", "claude-glm", "codex", "codex-login", "shell", "aider"].map((k) => [isClaude(of(k)), hasState(of(k)), sessionTitle(of(k))])).toEqual([
    [true, true, "Fix the build"],
    [true, true, "Fix the build"],
    [false, true, "Fix the build"],
    [false, false, "web-1"],
    [false, false, "web-1"],
    [false, false, "web-1"],
  ]);
});

test("Codex shows the request after uploads and falls back to the session name until it has a title", () => {
  const cx = s("repo-191552", "/w", 1, { kind: "astra", harness: "codex" });
  expect(sessionTitle({ ...cx, title: "@/home/u/.blimp/uploads/a.png\n/home/u/.blimp/uploads/b.png Fix video playback" })).toBe("Fix video playback");
  expect(sessionTitle({ ...cx, title: "Check @src/video.ts\nHere is the error log" })).toBe("Check @src/video.ts");
  expect(sessionTitle({ ...cx, title: "Video playback" })).toBe("Video playback");
  expect(sessionTitle({ ...cx, title: "@/home/u/.blimp/uploads/a.png" })).toBe(cx.name);
  expect(sessionTitle({ ...cx, title: "(new session)" })).toBe(cx.name);
  expect(sessionTitle({ ...cx, title: "  " })).toBe(cx.name);
  expect(sessionTitle({ ...cx, kind: "codex-login", title: "Sign in" })).toBe(cx.name);
});

test("harness and Antigravity: custom Claude kinds, Antigravity state/title, and earlier dedup", () => {
  const customClaude = s("c-1", "/w", 1, { kind: "claude-team", harness: "claude", title: "Custom Claude" });
  const customGlm = s("g-1", "/w", 1, { kind: "glm-box", harness: "glm", title: "Custom GLM" });
  const customOther = s("o-1", "/w", 1, { kind: "penharness", harness: "custom", title: "Pen" });
  expect(isClaude(customClaude)).toBe(true);
  expect(isClaude(customGlm)).toBe(true);
  expect(isClaude(customOther)).toBe(false);

  const agyBuiltin = s("agy-1", "/w", 1, { kind: "antigravity", title: "Refactor auth" });
  const agyCustom = s("agy-2", "/w", 1, { kind: "gemini-neon", harness: "antigravity", title: "Add dark mode" });
  const agyBlank = s("agy-3", "/w", 1, { kind: "antigravity", harness: "antigravity", title: "(new session)" });
  const agyEmpty = s("agy-4", "/w", 1, { kind: "antigravity", harness: "antigravity", title: "" });

  expect(isAntigravity(agyBuiltin)).toBe(true);
  expect(isAntigravity(agyCustom)).toBe(true);
  expect(isAntigravity(customClaude)).toBe(false);

  expect(hasState(agyBuiltin)).toBe(true);
  expect(hasState(agyCustom)).toBe(true);

  expect(sessionTitle(agyBuiltin)).toBe("Refactor auth");
  expect(sessionTitle(agyCustom)).toBe("Add dark mode");
  expect(sessionTitle(agyBlank)).toBe("agy-3");
  expect(sessionTitle(agyEmpty)).toBe("agy-4");

  const convs = [
    { sessionId: "c-open", title: "Open Claude", updatedAt: 4, harness: "claude" as const },
    { sessionId: "a-open", title: "Open AGY", updatedAt: 3, harness: "antigravity" as const },
    { sessionId: "c-past", title: "Past Claude", updatedAt: 2, harness: "claude" as const },
    { sessionId: "a-past", title: "Past AGY", updatedAt: 1, harness: "antigravity" as const },
  ];
  const running = [
    s("r-claude", "/w", 1, { sessionId: "c-open", harness: "claude" }),
    s("r-agy", "/w", 2, { kind: "gemini-neon", harness: "antigravity", sessionId: "a-open" }),
  ];
  expect(earlier(convs, running).map((c) => c.sessionId)).toEqual(["c-past", "a-past"]);
});
