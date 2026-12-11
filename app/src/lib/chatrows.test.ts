import { expect, test } from "bun:test";
import type { Job } from "./api";
import type { ChatMessage } from "./chat";
import { activity, didWords, nowDoing, peerMessage, pendingTools, plainCommand, ranFor, rows } from "./chatrows";

const user = (id: string, text: string): ChatMessage => ({ id, at: 1, role: "user", text });
const says = (id: string, text: string): ChatMessage => ({ id, at: 2, role: "assistant", text });
// output null: none yet.
const tool = (id: string, summary = "Ran `ls`", output: string | null = "a.txt") =>
  ({ id, at: 3, role: "tool", name: "Bash", summary, input: "ls", ...(output !== null && { output }) }) as Extract<ChatMessage, { role: "tool" }>;

test("without tools every message is its own row", () => {
  const list = [user("a", "hi"), says("b", "hello")];
  expect(rows(list)).toEqual([
    { kind: "message", m: list[0] },
    { kind: "message", m: list[1] },
  ]);
});

test("one tool stays a message row", () => {
  const list = [user("a", "hi"), tool("t1"), says("b", "done")];
  expect(rows(list).map((r) => r.kind)).toEqual(["message", "message", "message"]);
  expect(rows(list)[1]).toEqual({ kind: "message", m: list[1] });
});

test("three tools in a row are one steps row under the first one's id", () => {
  const t = [tool("t1"), tool("t2"), tool("t3")];
  const r = rows([user("a", "hi"), ...t, says("b", "done")]);
  expect(r.map((x) => x.kind)).toEqual(["message", "steps", "message"]);
  expect(r[1]).toEqual({ kind: "steps", id: "t1", tools: t });
});

test("two runs split by Claude's text are two steps rows", () => {
  const r = rows([tool("t1"), tool("t2"), says("b", "now the tests"), tool("t3"), tool("t4")]);
  expect(r.map((x) => (x.kind === "steps" ? x.id : x.m.id))).toEqual(["t1", "b", "t3"]);
  expect(r[2].kind === "steps" && r[2].tools.map((t) => t.id)).toEqual(["t3", "t4"]);
});

test("one pending tool is left out of the rows and is what pendingTools returns", () => {
  const list = [user("a", "hi"), tool("t1"), tool("t2"), tool("t3", "Ran `bun test`", null)];
  const pending = pendingTools(list, true);
  expect(pending.map((t) => t.id)).toEqual(["t3"]);
  const r = rows(list, pending);
  expect(r.map((x) => (x.kind === "steps" ? x.id : x.m.id))).toEqual(["a", "t1"]);
  expect(r[1].kind === "steps" && r[1].tools.map((t) => t.id)).toEqual(["t1", "t2"]);
  // Left with one tool, the run is a message row again.
  const two = [tool("t1"), tool("t2", "Ran `x`", null)];
  expect(rows(two, pendingTools(two, true))).toEqual([{ kind: "message", m: tool("t1") }]);
});

test("two parallel pending tools are both in front and both out of the rows", () => {
  const list = [user("a", "hi"), tool("t1"), tool("t2", "Ran `bun test`", null), tool("t3", "Read a.ts", null)];
  const pending = pendingTools(list, true);
  expect(pending.map((t) => t.id)).toEqual(["t2", "t3"]);
  expect(rows(list, pending)).toEqual([
    { kind: "message", m: list[0] },
    { kind: "message", m: list[1] },
  ]);
  expect(activity({ messages: list, working: true, draft: false, asked: false }).front).toEqual([
    { id: "t2", label: "Running bun test", since: 3 },
    { id: "t3", label: "Reading a.ts", since: 3 },
  ]);
});

test("a pending Agent shows as kind Agent with its description", () => {
  const agent = { ...tool("g1", "Agent: Find the flaky test", null), name: "Agent" };
  const task = { ...tool("g2", "Agent: Read the docs", null), name: "Task" };
  expect(activity({ messages: [user("a", "hi"), agent, task], working: true, draft: false, asked: false }).front).toEqual([
    { id: "g1", kind: "Agent", label: "Find the flaky test", since: 3 },
    { id: "g2", kind: "Agent", label: "Read the docs", since: 3 },
  ]);
});

test("a tool without output that isn't in the trailing run of tools is not pending", () => {
  expect(pendingTools([tool("t1", "Ran `x`", null), says("b", "hm")], true)).toEqual([]);
  expect(pendingTools([tool("t1", "Ran `x`", null), says("b", "hm"), tool("t2", "Ran `y`", null)], true).map((t) => t.id)).toEqual(["t2"]);
  expect(pendingTools([tool("t1"), tool("t2")], true)).toEqual([]);
  expect(pendingTools([], true)).toEqual([]);
});

test("nothing is pending and nothing is in front while the session isn't working, even a tool without output", () => {
  const list = [tool("t1", "Ran `x`", null)];
  expect(pendingTools(list, false)).toEqual([]);
  expect(activity({ messages: list, working: false, draft: false, asked: false }).front).toEqual([]);
});

test("working with nothing pending: Working…, unless a reply is being written", () => {
  const list = [user("a", "hi")];
  expect(activity({ messages: list, working: true, draft: false, asked: false }).front).toEqual([{ id: "working", label: "Working…" }]);
  expect(activity({ messages: list, working: true, draft: true, asked: false }).front).toEqual([]);
  // A pending tool still shows while a draft does.
  expect(activity({ messages: [tool("t1", "Ran `x`", null)], working: true, draft: true, asked: false }).front.map((d) => d.id)).toEqual(["t1"]);
});

test("working with nothing pending names the turn's last finished tool, not one from before the last message", () => {
  const turn = [user("a", "hi"), tool("t1", "Read a.ts"), tool("t2", "Ran `bun test`"), says("b", "Tests pass, now the build")];
  expect(activity({ messages: turn, working: true, draft: false, asked: false }).front).toEqual([{ id: "working", label: "Working…", line: "Ran bun test" }]);
  const before = [user("a", "hi"), tool("t1", "Ran `bun test`"), says("b", "done"), user("c", "and now?")];
  expect(activity({ messages: before, working: true, draft: false, asked: false }).front).toEqual([{ id: "working", label: "Working…" }]);
  // A pending tool still wins, and the finished one stays in the rows.
  const pending = [...turn, tool("t3", "Ran `bun run build`", null)];
  expect(activity({ messages: pending, working: true, draft: false, asked: false }).front).toEqual([{ id: "t3", label: "Running bun run build", since: 3 }]);
  expect(rows(turn, pendingTools(turn, true)).map((r) => (r.kind === "steps" ? r.id : r.m.id))).toEqual(["a", "t1", "b"]);
});

const job = (id: string, status: Job["status"], o: Partial<Job> = {}): Job => ({ id, kind: "bash", label: `job ${id}`, startedAt: 100, status, ...o });

test("while a prompt card is up nothing is in front, but jobs are still in the background", () => {
  const a = activity({ messages: [tool("t1", "Ran `x`", null)], working: true, draft: false, asked: true, jobs: [job("j1", "running")] });
  expect(a.front).toEqual([]);
  expect(a.back.map((d) => d.id)).toEqual(["j1"]);
});

test("only running jobs are in the background, with their kind word and last line", () => {
  const jobs = [
    job("j1", "running", { kind: "monitor", label: "Watch the deploy", lastLine: "step 3 of 5" }),
    job("j2", "done"),
    job("j3", "failed"),
    job("j4", "stopped"),
    job("j5", "running", { kind: "agent", label: "Review the diff", startedAt: 200 }),
  ];
  expect(activity({ messages: [], working: false, draft: false, asked: false, jobs }).back).toEqual([
    { id: "j1", kind: "Monitor", label: "Watch the deploy", since: 100, line: "step 3 of 5" },
    { id: "j5", kind: "Agent", label: "Review the diff", since: 200 },
  ]);
  expect(activity({ messages: [], working: false, draft: false, asked: false }).back).toEqual([]);
});

test("ranFor: seconds under a minute, then minutes and hours", () => {
  expect(ranFor(5_000)).toBe("5s");
  expect(ranFor(59_000)).toBe("59s");
  expect(ranFor(61_000)).toBe("1m");
  expect(ranFor(65 * 60_000)).toBe("1h 5m");
});

test("nowDoing says each summary in the present", () => {
  expect(nowDoing(tool("t", "Ran `cd app && bun test`"))).toBe("Running bun test");
  expect(nowDoing(tool("t", "Edited src/chat.ts"))).toBe("Editing src/chat.ts");
  expect(nowDoing(tool("t", "Wrote notes.md"))).toBe("Writing notes.md");
  expect(nowDoing(tool("t", "Read README.md"))).toBe("Reading README.md");
  expect(nowDoing(tool("t", "Searched for chatData"))).toBe("Searching for chatData");
  expect(nowDoing(tool("t", "Agent: find the bug"))).toBe("Agent: find the bug…");
  expect(nowDoing(tool("t", "WebFetch"))).toBe("WebFetch…");
});

test("a command's title, when it has one, is what the working lines say, as it is", () => {
  const titled = { ...tool("t2", "Ran `bun test`", null), title: "Run the server tests" };
  expect(nowDoing(titled)).toBe("Run the server tests");
  expect(didWords(titled)).toBe("Run the server tests");
  expect(activity({ messages: [user("a", "hi"), titled], working: true, draft: false, asked: false }).front).toEqual([{ id: "t2", label: "Run the server tests", since: 3 }]);
  const done = [user("a", "hi"), { ...titled, output: "ok" }];
  expect(activity({ messages: done, working: true, draft: false, asked: false }).front).toEqual([{ id: "working", label: "Working…", line: "Run the server tests" }]);
  // Without one: the summary, a command's plain.
  expect(didWords(tool("t", "Ran `cd app && bun test`"))).toBe("Ran bun test");
  expect(didWords(tool("t", "Read a.ts"))).toBe("Read a.ts");
});

test("plainCommand drops leading exports and cds, and cuts to 60 characters", () => {
  expect(plainCommand('export PATH="$HOME/.bun/bin:$HOME/.local/bin:$PATH"; cd /Users/mbeato/blimp-chat')).toBe("cd /Users/mbeato/blimp-chat");
  expect(plainCommand('export PATH="$HOME/.bun/bin:$PATH" && cd /Users/me/p && bun test test/chat.test.ts')).toBe("bun test test/chat.test.ts");
  expect(plainCommand("export A=1; export B='x y'; cd \"my dir\"; git status")).toBe("git status");
  expect(plainCommand("cd x")).toBe("cd x");
  expect(plainCommand("cd app && cd src;")).toBe("cd app && cd src;");
  expect(plainCommand("bun test")).toBe("bun test");
  expect(plainCommand("x".repeat(60))).toBe("x".repeat(60));
  expect(plainCommand("x".repeat(61))).toBe("x".repeat(59) + "…");
  expect(plainCommand("x".repeat(58) + "😀" + "y")).toBe("x".repeat(58) + "…");
});

const peer = (attrs: string, inner: string) =>
  `Another Claude session sent a message:\n<teammate-message${attrs}>\n${inner}\n</teammate-message>\n\nThis came from another Claude session, not from the user.`;

test("peerMessage: a teammate's JSON result is its Markdown body", () => {
  expect(peerMessage(peer(' teammate_id="chat-preview-builder" summary="done"', JSON.stringify({ result: "## Done\n\nAll **three** parts." })))).toEqual({
    from: "chat-preview-builder",
    body: "## Done\n\nAll **three** parts.",
    markdown: true,
  });
});

test("peerMessage: a body that isn't JSON with a result is plain text; no teammate_id has no sender", () => {
  expect(peerMessage(peer(' teammate_id="team-lead"', "Build the plan in docs/plan.md"))).toEqual({ from: "team-lead", body: "Build the plan in docs/plan.md", markdown: false });
  expect(peerMessage(peer("", '{"status":"ok"}'))).toEqual({ body: '{"status":"ok"}', markdown: false });
});

test("peerMessage: your own words are never folded", () => {
  expect(peerMessage('Why does the log have a <teammate-message teammate_id="x"> block in it?')).toBeUndefined();
  expect(peerMessage("Another Claude session sent a message: but nothing else")).toBeUndefined();
  expect(peerMessage("hello")).toBeUndefined();
});

test("completed or async helper agent calls extract as agent rows instead of folding into steps", () => {
  const agent = {
    ...tool("a1", "Agent: Find the flaky test", "Found it in checkout.spec.ts"),
    name: "Agent",
    agent: { id: "ag1", role: "Explore", async: true },
  };
  const task = {
    ...tool("a2", "Agent: Check docs", "Docs look good"),
    name: "Task",
  };
  const list = [user("u1", "go"), tool("t1"), tool("t2"), agent, tool("t3"), task, says("s1", "done")];
  const r = rows(list);
  expect(r.map((x) => x.kind)).toEqual(["message", "steps", "agent", "message", "agent", "message"]);
  expect(r[2]).toEqual({ kind: "agent", m: agent });
  expect(r[4]).toEqual({ kind: "agent", m: task });
});

test("pending foreground Agent stays in pendingTools and out of rows while working", () => {
  const pendingAgent = { ...tool("g1", "Agent: Find the flaky test", null), name: "Agent", agent: { role: "Explore" } };
  const list = [user("u1", "go"), tool("t1"), pendingAgent];
  const pending = pendingTools(list, true);
  expect(pending.map((t) => t.id)).toEqual(["g1"]);
  const r = rows(list, pending);
  expect(r.map((x) => (x.kind === "steps" ? x.id : x.m.id))).toEqual(["u1", "t1"]);
  expect(activity({ messages: list, working: true, draft: false, asked: false }).front).toEqual([
    { id: "g1", kind: "Agent", label: "Find the flaky test", since: 3 },
  ]);
});
