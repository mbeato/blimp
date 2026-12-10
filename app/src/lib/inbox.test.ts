import { expect, test } from "bun:test";
import type { Conversation, Note, Prompt, Session } from "./api";
import { askedWords, inbox, needsYou } from "./inbox";

const s = (name: string, extra: Partial<Session> = {}): Session => ({
  name,
  kind: "claude",
  pid: 1,
  clients: 0,
  created: 1,
  dir: "/p",
  cmd: "claude",
  sessionId: name + "-id",
  title: name.toUpperCase(),
  status: "idle",
  state: "done",
  updatedAt: 1000,
  ...extra,
});
const c = (id: string, extra: Partial<Conversation> = {}): Conversation => ({ sessionId: id, title: id.toUpperCase(), updatedAt: 500, ...extra });
const note = (status: Note["status"], text: string): Note => ({ status, text, at: 1 });
// Prompts as blimpd sends them (api.ts Prompt); these tests read only the summary and the questions.
const perm = (summary: string): Prompt => ({ at: 1, kind: "permission", tool: "Bash", summary, options: ["Yes", "No"], keys: ["1", "\x1b"], answerable: true });
const asks = (...qs: string[]): Prompt => ({ at: 1, kind: "question", questions: qs.map((question) => ({ question, multiSelect: false, options: [] })), answerable: true });
const other: Prompt = { at: 1, kind: "other", answerable: false };
const lines = (r: ReturnType<typeof inbox>) => ({
  waiting: r.waiting.map((l) => `${l.title}: ${l.words ?? ""}`),
  done: r.done.map((l) => `${l.title}: ${l.words ?? ""}`),
});

test("waiting on you: a session that waits, with what it asks; or one done with a question in its note", () => {
  const r = inbox(
    [
      s("perm", { state: "waiting", prompt: perm("Ran `bun test`"), note: note("done", "old") }),
      s("ask", { state: "waiting", prompt: asks("Which layout?") }),
      s("other", { state: "waiting", prompt: other, note: note("question", "release it?") }),
      s("prose", { state: "done", note: note("question", "ship v0.2.16?") }),
    ],
    [],
  );
  expect(lines(r).waiting).toEqual(["PERM: Ran `bun test`", "ASK: Which layout?", "OTHER: release it?", "PROSE: ship v0.2.16?"]);
});

test("work still going on is under Working, the longest-running first; a turn done mid-way, even unread, is with the other sessions", () => {
  const r = inbox(
    [
      s("busy", { state: "working", unread: true, updatedAt: 9000, stateSince: 5000, note: note("done", "released") }),
      s("older", { state: "working", updatedAt: 9500, stateSince: 2000 }),
      s("part", { unread: true, note: note("progress", "fixing a flaky test") }),
    ],
    [],
  );
  expect(lines(r)).toEqual({ waiting: [], done: [] });
  expect(r.working.map((l) => l.id)).toEqual(["session-older", "session-busy"]);
  expect(r.working.map((l) => l.since)).toEqual([2000, 5000]);
  expect(r.other.map((l) => l.id)).toEqual(["session-part"]);
  expect(Object.keys(r)).toEqual(["waiting", "done", "working", "other"]);
});

test("shells, runs and sessions already read are the other sessions, newest first", () => {
  const r = inbox([s("read", { unread: false, updatedAt: 2000 }), s("sh", { kind: "shell", sessionId: undefined, state: "unknown", updatedAt: 3000 })], []);
  expect(r.other.map((l) => l.id)).toEqual(["session-sh", "session-read"]);
  expect(r.other.map((l) => l.words)).toEqual([undefined, undefined]);
});

test("needs you: the project's waiting sessions, oldest wait first, with its past questions; then the other projects'", () => {
  const yes = { kind: "permission" as const, summary: "Ran `ls`" };
  const sessions = [
    s("new", { state: "waiting", stateSince: 9000, updatedAt: 9000, prompt: yes }),
    s("far", { dir: "/q", state: "waiting", stateSince: 2000, updatedAt: 2000, prompt: yes }),
    s("asks", { stateSince: 5000, updatedAt: 5000, note: note("question", "ship it?") }),
    s("away", { dir: "/q", stateSince: 1000, updatedAt: 1000, note: note("question", "which one?") }),
    s("busy", { state: "working", stateSince: 1000 }),
  ];
  const r = needsYou("/p", sessions, [c("c1", { unread: true, updatedAt: 4000, note: note("question", "which?") }), c("c2", { unread: true, updatedAt: 3000, note: note("done", "x") })]);
  expect(r.map((l) => l.id)).toEqual(["past-c1", "session-asks", "session-new", "session-away", "session-far"]);
  expect(r.map((l) => l.words)).toEqual(["which?", "ship it?", "Ran `ls`", "which one?", "Ran `ls`"]);
  // another project's waits follow, in every project's
  expect(needsYou("/q", sessions).map((l) => l.id)).toEqual(["session-away", "session-far", "session-asks", "session-new"]);
});

// The phone's cases (ios/BlimpKit/Tests/BlimpKitTests/InboxTests.swift).
const waits = (name: string, dir: string, since: number, extra: Partial<Session> = {}) =>
  s(name, { dir, state: "waiting", stateSince: since, updatedAt: since, prompt: { kind: "permission", summary: "Ran `ls`" }, ...extra });

test("needs you lists this project's lines first, then the other projects' oldest first, each with its place", () => {
  const sessions = [waits("here-new", "/p", 9000), waits("far-new", "/r", 7000), waits("far-old", "/q", 1000), waits("here-old", "/p", 5000), waits("far-mid", "/q", 3000)];
  const r = needsYou("/p", sessions, [c("asked", { unread: true, updatedAt: 8000, note: note("question", "which?") })]);
  // this project's first, even though the other projects' waits are older
  expect(r.map((l) => l.id)).toEqual(["session-here-old", "past-asked", "session-here-new", "session-far-old", "session-far-mid", "session-far-new"]);
  expect(r.map((l) => l.place)).toEqual([undefined, undefined, undefined, "q", "q", "r"]);
});

test("a hidden project's wait is left out, but never the shown project's", () => {
  const sessions = [waits("here", "/p", 1000), waits("hid", "/h", 2000), waits("far", "/q", 3000)];
  expect(needsYou("/p", sessions, [], new Set(["/h"])).map((l) => l.id)).toEqual(["session-here", "session-far"]);
  // the project on screen is hidden: its own lines are still there
  expect(needsYou("/p", sessions, [], new Set(["/p", "/h"])).map((l) => l.id)).toEqual(["session-here", "session-far"]);
});

test("the assistant's wait and another project's question note are listed with their place", () => {
  const assistant = waits("assistant", "/home/u/.blimp/assistant", 2000, { assistant: true });
  const asks = waits("asks", "/q", 1000, { state: "done", prompt: undefined, note: note("question", "ship it?") });
  // done with a note that isn't a question, or working: not waiting on you
  const fine = waits("fine", "/q", 500, { state: "done", prompt: undefined, note: note("done", "shipped") });
  const busy = waits("busy", "/q", 500, { state: "working", prompt: undefined });
  const r = needsYou("/p", [assistant, asks, fine, busy]);
  expect(r.map((l) => l.id)).toEqual(["session-asks", "session-assistant"]);
  expect(r.map((l) => l.place)).toEqual(["q", "Assistant"]);
  expect(r.map((l) => l.words)).toEqual(["ship it?", "Ran `ls`"]);
});

test("only the shown project's past conversations are listed", () => {
  const read = waits("read", "/q", 500, { state: "done", prompt: undefined, unread: false });
  const r = needsYou("/p", [read, waits("far", "/q", 100)], [c("asked", { unread: true, updatedAt: 8000, note: note("question", "which?") })]);
  expect(r.map((l) => l.id)).toEqual(["past-asked", "session-far"]);
  expect(r.map((l) => l.place)).toEqual([undefined, "q"]);
});

test("a line from another project names its repo and branch", () => {
  const sub = waits("sub", "/home/u/web/app", 1000, { work: { branch: "feat-x", root: "/home/u/web" } });
  const tree = waits("tree", "/home/u/web-eng-12", 1500, { work: { branch: "eng-12", root: "/home/u/web-eng-12", worktree: true, main: "/home/u/web" } });
  const here = waits("here", "/p", 2000, { work: { branch: "main", root: "/p" } });
  expect(needsYou("/p", [sub, tree, here]).map((l) => l.place)).toEqual([undefined, "web · feat-x", "web · eng-12"]);
});

test("done: a session done and unread, with its note; once seen it's gone", () => {
  const r = inbox([s("new", { unread: true, note: note("done", "v0.2.16 out") }), s("read", { unread: false, note: note("done", "x") }), s("bare", { unread: true })], []);
  expect(lines(r).done).toEqual(["NEW: v0.2.16 out", "BARE: "]);
});

test("earlier conversations: only unread ones, under the heading their note gives (done without one; not one still in progress)", () => {
  const r = inbox([], [c("a", { unread: true, note: note("done", "fixed") }), c("b", { unread: true, note: note("progress", "half way") }), c("q", { unread: true, note: note("question", "which?") }), c("d", { unread: false, note: note("done", "x") }), c("e", { unread: true })]);
  expect(lines(r)).toEqual({ waiting: ["Q: which?"], done: ["A: fixed", "E: "] });
  expect(r.done[0].conversation?.sessionId).toBe("a");
  expect(r.done[0].session).toBeUndefined();
});

test("newest activity first within a heading; shells and idle read sessions don't show", () => {
  const r = inbox(
    [s("old", { unread: true, updatedAt: 100 }), s("newer", { unread: true, updatedAt: 900 }), s("sh", { kind: "shell", sessionId: undefined, state: "unknown" })],
    [c("mid", { unread: true, updatedAt: 500 })],
  );
  expect(r.done.map((l) => l.id)).toEqual(["session-newer", "past-mid", "session-old"]);
  expect(r.waiting.length).toBe(0);
});

test("askedWords", () => {
  expect(askedWords(perm("Edited a.ts"))).toBe("Edited a.ts");
  expect(askedWords(asks("A?", "B?"))).toBe("A?");
  expect(askedWords(other)).toBeUndefined();
  expect(askedWords(undefined)).toBeUndefined();
});
