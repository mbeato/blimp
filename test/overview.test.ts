// What the assistant's look commands print (src/overview.ts): every project's sessions and unread past
// conversations, and a conversation's messages.

import { describe, expect, spyOn, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runStart } from "../src/act";
import type { ChatMessage } from "../src/chat";
import { ago, asks, messagesText, overviewReport, overviewText, type OverviewInput, type Past, readTargetMessages, readThreadReport, resolveReadTarget, runOverview, runRead, speakerForHarness } from "../src/overview";
import { promptFromHook } from "../src/prompt";
import type { Session } from "../src/sessions";

const T = 1_800_000_000_000;
const s = (name: string, o: Partial<Session> = {}): Session => ({
  name, pid: 1, clients: 0, created: (T - 3_600_000) / 1000, dir: "/u/blimp", cmd: "claude", kind: "claude",
  title: name, status: "idle", state: "done", unread: false, ...o,
});
const input = (o: Partial<OverviewInput> = {}): OverviewInput => ({
  sessions: [], folders: [], earlier: new Map(), hidden: new Set(), skip: "/u/.blimp/assistant", home: "/u", now: T, ...o,
});

test("ago: just now, minutes, hours, days", () => {
  expect([ago(T - 30_000, T), ago(T - 5 * 60_000, T), ago(T - 3 * 3_600_000, T), ago(T - 2 * 86_400_000, T)]).toEqual(["just now", "5m ago", "3h ago", "2d ago"]);
});

test("each project under its folder (~ for home), each session with its state, how long, its label and its note", () => {
  const text = overviewText(input({
    folders: ["/u/blimp", "/u/api"],
    sessions: [
      s("blimp-1", { title: "phone feed", state: "working", stateSince: T - 120_000 }),
      s("blimp-2", { title: "brand", unread: true, stateSince: T - 600_000, note: { status: "done", text: "icons rendered", at: T } }),
      s("api-1", { dir: "/u/api", title: "tests", kind: "codex", label: "Codex", stateSince: T - 60_000 }),
    ],
  }));
  expect(text).toBe([
    "~/blimp",
    '  blimp-1  "phone feed"  working, 2m ago',
    '  blimp-2  "brand"  new reply, 10m ago | note: icons rendered',
    "",
    "~/api",
    '  api-1  "tests" (Codex)  idle, 1m ago',
  ].join("\n"));
});

test("a waiting session says what it asks, with numbered options", () => {
  const prompt = { ...promptFromHook({ hook_event_name: "PermissionRequest", tool_name: "Bash", tool_input: { command: "ls" }, cwd: "/u/blimp" })!, at: T };
  const text = overviewText(input({ sessions: [s("blimp-1", { title: "fix", state: "waiting", stateSince: T, prompt })] }));
  expect(text).toBe(`~/blimp\n  blimp-1  "fix"  needs you, just now\n    asks: ${asks(prompt)}`);
  expect(asks(prompt)).toEndWith("| options: 1. Yes  2. No");
  expect(asks({ kind: "trust", folder: "/u/x", options: ["Yes, I trust this folder", "No, exit"], answerable: true })).toBe("whether to trust the folder /u/x | options: 1. Yes, I trust this folder  2. No, exit");
  const two = { kind: "question" as const, answerable: true, questions: [
    { question: "Which?", multiSelect: false, options: [{ label: "A" }, { label: "B" }] },
    { question: "And?", multiSelect: false, options: [{ label: "C" }] },
  ] };
  expect(asks(two)).toBe("Which? | options: 1. A  2. B (answer it in the app: it has several parts or choices)");
  expect(asks({ kind: "other", answerable: false })).toBe("something only the terminal shows (answer it in the app)");
});

test("unread past conversations no running session has open, at most 5, with their ids; hidden projects, the assistant's folder and runs left out", () => {
  const past = (id: string, o: Partial<Past> = {}): Past => ({ sessionId: id, title: `t${id}`, updatedAt: T - 3_600_000, unread: true, ...o });
  const open = s("blimp-1", { sessionId: "open" });
  const earlier = new Map([
    ["/u/blimp", [past("open"), past("read", { unread: false }), past("1", { note: { status: "done", text: "shipped", at: T } }), past("2"), past("3"), past("4"), past("5"), past("6")]],
    ["/u/secret", [past("s")]],
  ]);
  const text = overviewText(input({
    folders: ["/u/blimp", "/u/secret", "/u/.blimp/assistant"],
    hidden: new Set(["/u/secret"]),
    earlier,
    sessions: [open, s("assistant", { dir: "/u/.blimp/assistant" }), s("blimp-run", { kind: "run" })],
  }));
  expect(text).toBe([
    "~/blimp",
    '  blimp-1  "blimp-1"  idle, 1h ago',
    '  earlier 1  "t1"  unread, 1h ago | note: shipped',
    '  earlier 2  "t2"  unread, 1h ago',
    '  earlier 3  "t3"  unread, 1h ago',
    '  earlier 4  "t4"  unread, 1h ago',
    '  earlier 5  "t5"  unread, 1h ago',
  ].join("\n"));
});

test("a session's branch, whether it's a worktree, and its pull requests with their checks, review and conflict", () => {
  const pr = { title: "t", url: "https://github.com/o/r/pull/1" };
  const line = (o: Partial<Session>) => overviewText(input({ sessions: [s("blimp-1", { stateSince: T - 60_000, ...o })] })).split("\n")[1];
  expect(line({ note: { status: "done", text: "pushed", at: T }, work: { branch: "fix-list", root: "/u/blimp", prs: [{ ...pr, number: 7, state: "OPEN", checks: "fail", review: "changes", conflict: true }] } }))
    .toBe('  blimp-1  "blimp-1"  idle, 1m ago | note: pushed | branch: fix-list | PR #7 open, checks fail, review changes, conflict');
  expect(line({ work: { branch: "fix-list", prs: [{ ...pr, number: 8, state: "OPEN", checks: "pending" }, { ...pr, number: 6, state: "MERGED" }] } }))
    .toBe('  blimp-1  "blimp-1"  idle, 1m ago | branch: fix-list | PR #8 open, checks pending | PR #6 merged');
  expect(line({ work: { branch: "one-list", root: "/u/blimp-one-list", worktree: true } }))
    .toBe('  blimp-1  "blimp-1"  idle, 1m ago | branch: one-list (worktree)');
  expect(line({ work: { root: "/u/blimp" } })).toBe('  blimp-1  "blimp-1"  idle, 1m ago');
});

test("a worker says so, after its branch", () => {
  const pr = { title: "t", url: "https://github.com/o/r/pull/1" };
  const line = (o: Partial<Session>) => overviewText(input({ sessions: [s("blimp-1", { stateSince: T - 60_000, ...o })] })).split("\n")[1];
  expect(line({ worker: true, work: { branch: "worktree-fix", worktree: true, prs: [{ ...pr, number: 7, state: "OPEN" }] } }))
    .toBe('  blimp-1  "blimp-1"  idle, 1m ago | branch: worktree-fix (worktree) | worker | PR #7 open');
  expect(line({ worker: true })).toBe('  blimp-1  "blimp-1"  idle, 1m ago | worker');
});

describe("a session stopped by a usage limit", () => {
  // Built on this machine's clock, as overview prints: 10:00 local on Jan 15.
  const now = new Date(2027, 0, 15, 10, 0).getTime();
  const at = (d: number, h: number, m = 0) => new Date(2027, 0, d, h, m).getTime();
  const line = (o: Partial<Session>) => overviewText(input({ now, sessions: [s("blimp-1", { stateSince: now - 60_000, ...o })] })).split("\n")[1];

  test("says so after its state, with when it resumes in the server's time", () => {
    expect(line({ limit: { until: at(15, 14) } })).toBe('  blimp-1  "blimp-1"  idle, 1m ago | stopped by a limit, resumes 14:00');
    expect(line({ limit: {} })).toBe('  blimp-1  "blimp-1"  idle, 1m ago | stopped by a limit');
  });

  test("a reset on another day says the day", () => {
    expect(line({ limit: { until: at(18, 13) } })).toBe('  blimp-1  "blimp-1"  idle, 1m ago | stopped by a limit, resumes Jan 18 13:00');
  });

  test("a reset already past says the limit has reset", () => {
    expect(line({ limit: { until: at(15, 9, 30) } })).toBe('  blimp-1  "blimp-1"  idle, 1m ago | stopped by a limit, limit reset at 09:30');
    expect(line({ limit: { until: now } })).toBe('  blimp-1  "blimp-1"  idle, 1m ago | stopped by a limit, limit reset at 10:00');
    expect(line({ limit: { until: at(14, 22) } })).toBe('  blimp-1  "blimp-1"  idle, 1m ago | stopped by a limit, limit reset at Jan 14 22:00');
  });

  test("shown with an unread reply or a question in its note too, not hidden behind them", () => {
    expect(line({ unread: true, limit: { until: at(15, 14) } })).toBe('  blimp-1  "blimp-1"  new reply, 1m ago | stopped by a limit, resumes 14:00');
    expect(line({ note: { status: "question", text: "which one?", at: now }, limit: { until: at(15, 14) } }))
      .toBe('  blimp-1  "blimp-1"  needs you, 1m ago | stopped by a limit, resumes 14:00 | note: which one?');
  });

  test("only on a session that is done: one working again isn't stopped", () => {
    expect(line({ state: "working", limit: { until: at(15, 14) } })).toBe('  blimp-1  "blimp-1"  working, 1m ago');
  });
});

test("nothing at all", () => {
  expect(overviewText(input())).toBe("Nothing is running, and nothing is unread.");
});

test("session overlaps and merge conflicts appear on the session line", () => {
  const line = (o: Partial<Session>) => overviewText(input({ sessions: [s("blimp-1", { stateSince: T - 60_000, ...o })] })).split("\n")[1];
  expect(
    line({
      overlaps: [
        { with: "codex-1", withTitle: "Fix", withHarness: "codex", withBranch: "eng-1", kind: "file-overlap", files: ["src/a.ts", "src/b.ts"], at: T },
        { with: "agy-2", withTitle: "Auth", withHarness: "antigravity", withBranch: "eng-2", kind: "merge-conflict", files: ["src/auth.ts"], at: T },
      ],
    }),
  ).toBe('  blimp-1  "blimp-1"  idle, 1m ago | overlaps: codex-1 (2 files) | merge conflict: agy-2 (src/auth.ts)');
});

test("messages as you:, claude:, tool: and !, a long one cut", () => {
  const list: ChatMessage[] = [
    { id: "1", at: T, role: "user", text: "fix it" },
    { id: "2", at: T, role: "tool", name: "Bash", summary: "Ran `bun test`", input: "", error: true },
    { id: "3", at: T, role: "assistant", text: "x".repeat(2500) },
    { id: "4", at: T, role: "shell", input: "git status" },
    { id: "5", at: T, role: "compacted" },
  ];
  expect(messagesText(list)).toBe(["you: fix it", "tool: Ran `bun test` (failed)", `claude: ${"x".repeat(2000)} … (cut)`, "! git status", "(the conversation was compacted here)"].join("\n\n"));
  expect(messagesText([{ id: "1", at: T, role: "assistant", text: "done" }], speakerForHarness("codex"))).toBe("codex: done");
  expect(messagesText([{ id: "1", at: T, role: "assistant", text: "done" }], speakerForHarness("antigravity"))).toBe("antigravity: done");
  expect(
    messagesText([
      { id: "n1", at: T, role: "notice", kind: "error", text: "Rate limited", body: "Try again in 5m" },
      { id: "n2", at: T, role: "notice", kind: "switch", text: "Switched to Codex" },
    ]),
  ).toBe("[notice] Rate limited: Try again in 5m\n\n[notice] Switched to Codex");
});

describe("cross-model read target resolution and parsing", () => {
  test("reads live and UUID conversations across Claude, Codex, and Antigravity", async () => {
    const dir = mkdtempSync(join(tmpdir(), "blimp-read-"));
    try {
      const codexFile = join(dir, "codex.jsonl");
      writeFileSync(
        codexFile,
        [
          JSON.stringify({ timestamp: "2026-12-12T10:00:00Z", type: "event_msg", payload: { type: "item_completed", item: { type: "UserMessage", content: [{ type: "text", text: "check queue" }] } } }),
          JSON.stringify({ timestamp: "2026-12-12T10:00:05Z", type: "response_item", payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: "Queue looks healthy." }] } }),
        ].join("\n") + "\n",
      );

      const agyFile = join(dir, "agy.jsonl");
      writeFileSync(
        agyFile,
        [
          JSON.stringify({ step_index: 1, type: "USER_INPUT", created_at: "2026-12-12T10:01:00Z", content: "<USER_REQUEST>\naudit auth\n</USER_REQUEST>" }),
          JSON.stringify({ step_index: 2, type: "PLANNER_RESPONSE", created_at: "2026-12-12T10:01:05Z", content: "Auth middleware verified." }),
        ].join("\n") + "\n",
      );

      const codexId = "11111111-1111-4111-8111-111111111111";
      const agyId = "22222222-2222-4222-8222-222222222222";
      const deps = {
        claudePath: () => undefined,
        agyPath: (id: string) => (id === agyId ? agyFile : undefined),
        codexPath: (id: string) => (id === codexId ? codexFile : undefined),
        findSession: async (name: string) => {
          if (name === "cx-1") return s("cx-1", { kind: "codex", harness: "codex", sessionId: codexId, transcript: codexFile, dir });
          if (name === "agy-1") return s("agy-1", { kind: "antigravity", harness: "antigravity", sessionId: agyId, dir });
          if (name === "sh-1") return s("sh-1", { kind: "shell", harness: "shell", dir });
          return undefined;
        },
      };

      const cxTarget = await resolveReadTarget("cx-1", deps);
      expect("error" in cxTarget).toBe(false);
      if (!("error" in cxTarget)) {
        const msgs = await readTargetMessages(cxTarget, 10);
        expect(messagesText(msgs, speakerForHarness(cxTarget.harness))).toBe("you: check queue\n\ncodex: Queue looks healthy.");
      }

      const agyTarget = await resolveReadTarget("agy-1", deps);
      expect("error" in agyTarget).toBe(false);
      if (!("error" in agyTarget)) {
        const msgs = await readTargetMessages(agyTarget, 10);
        expect(messagesText(msgs, speakerForHarness(agyTarget.harness))).toBe("you: audit auth\n\nantigravity: Auth middleware verified.");
      }

      // UUID lookup falls through Claude -> Antigravity -> Codex
      expect(await resolveReadTarget(agyId, deps)).toMatchObject({ file: agyFile, harness: "antigravity" });
      expect(await resolveReadTarget(codexId, deps)).toMatchObject({ file: codexFile, harness: "codex" });
      expect(await resolveReadTarget("33333333-3333-4333-8333-333333333333", deps)).toEqual({ error: "no conversation 33333333-3333-4333-8333-333333333333" });
      expect(await resolveReadTarget("sh-1", deps)).toEqual({ error: "sh-1 has no conversation to read" });
      expect(await resolveReadTarget("missing", deps)).toEqual({ error: "no session named missing" });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("dir, channel, and coordinator filtering", () => {
  test("never lists coordinator sessions, even unfiltered", () => {
    const text = overviewText(input({
      folders: ["/u/blimp"],
      sessions: [
        s("blimp-1", { title: "thread one", stateSince: T - 60_000 }),
        s("coord-1234567890ab-general", {
          dir: "/u/.blimp/coordinators/1234567890ab/general",
          title: "coordinator",
          stateSince: T - 30_000,
          coordinator: { workspace: "/u/blimp", channelId: "general" },
        }),
      ],
    }));
    expect(text).toBe([
      "~/blimp",
      '  blimp-1  "thread one"  idle, 1m ago',
    ].join("\n"));
  });

  test("filters by dir (including linked worktrees via workspaceDir) and channel across live and earlier threads", () => {
    const past = (id: string, o: Partial<Past> = {}): Past => ({ sessionId: id, title: `p-${id}`, updatedAt: T - 3_600_000, unread: true, ...o });
    const sessions = [
      s("blimp-main", { dir: "/u/blimp", channelId: "general", title: "main gen", stateSince: T - 60_000 }),
      s("blimp-bugs", { dir: "/u/blimp", channelId: "ch_bugs", title: "main bugs", stateSince: T - 120_000 }),
      s("blimp-wt", { dir: "/u/blimp-wt", workspaceDir: "/u/blimp", channelId: "ch_bugs", title: "wt bugs", stateSince: T - 180_000 }),
      s("api-bugs", { dir: "/u/api", channelId: "ch_bugs", title: "api bugs", stateSince: T - 240_000 }),
      s("coord-1234567890ab-ch_bugs", {
        dir: "/u/.blimp/coordinators/1234567890ab/ch_bugs",
        title: "coord bugs",
        coordinator: { workspace: "/u/blimp", channelId: "ch_bugs" },
      }),
    ];
    const earlier = new Map<string, Past[]>([
      ["/u/blimp", [past("g1"), past("b1", { channelId: "ch_bugs" })]],
      ["/u/api", [past("a1", { channelId: "ch_bugs" })]],
    ]);

    // Filter by dir only: includes main repo + linked worktree, excludes /u/api and coordinator
    expect(overviewText(input({ folders: ["/u/blimp", "/u/api"], sessions, earlier, dir: "/u/blimp" }))).toBe([
      "~/blimp",
      '  blimp-main  "main gen"  idle, 1m ago',
      '  blimp-bugs  "main bugs"  idle, 2m ago',
      '  earlier g1  "p-g1"  unread, 1h ago',
      '  earlier b1  "p-b1"  unread, 1h ago',
      "",
      "~/blimp-wt",
      '  blimp-wt  "wt bugs"  idle, 3m ago',
    ].join("\n"));

    // Filter by dir + channel: scopes both live (including linked worktree) and unread earlier to ch_bugs
    expect(overviewText(input({ folders: ["/u/blimp", "/u/api"], sessions, earlier, dir: "/u/blimp", channel: "ch_bugs" }))).toBe([
      "~/blimp",
      '  blimp-bugs  "main bugs"  idle, 2m ago',
      '  earlier b1  "p-b1"  unread, 1h ago',
      "",
      "~/blimp-wt",
      '  blimp-wt  "wt bugs"  idle, 3m ago',
    ].join("\n"));

    // Filter by channel only: spans workspaces for that channel
    expect(overviewText(input({ folders: ["/u/blimp", "/u/api"], sessions, earlier, channel: "ch_bugs" }))).toBe([
      "~/blimp",
      '  blimp-bugs  "main bugs"  idle, 2m ago',
      '  earlier b1  "p-b1"  unread, 1h ago',
      "",
      "~/api",
      '  api-bugs  "api bugs"  idle, 4m ago',
      '  earlier a1  "p-a1"  unread, 1h ago',
      "",
      "~/blimp-wt",
      '  blimp-wt  "wt bugs"  idle, 3m ago',
    ].join("\n"));

    // Filter to a channel with no matching threads
    expect(overviewText(input({ folders: ["/u/blimp"], sessions, earlier, dir: "/u/blimp", channel: "ch_empty" }))).toBe(
      "Nothing is running, and nothing is unread.",
    );
  });

  test("runOverview validates --dir and --channel flags", async () => {
    const errs: string[] = [];
    const spy = spyOn(console, "error").mockImplementation((...args: unknown[]) => errs.push(args.map(String).join(" ")));
    try {
      for (const argv of [
        ["--unknown"],
        ["--dir"],
        ["--dir", ""],
        ["--channel"],
        ["--channel", ""],
        ["--dir", "/u/a", "--dir", "/u/b"],
        ["--channel", "--dir", "/u/a"],
      ]) {
        errs.length = 0;
        expect(await runOverview(argv)).toBe(1);
        expect(errs[0]).toBe("blimpd overview: usage: blimpd overview [--dir <folder>] [--channel <channelId>]");
      }
    } finally {
      spy.mockRestore();
    }
  });

  test("runStart rejects empty string flag values", async () => {
    const errs: string[] = [];
    const spy = spyOn(console, "error").mockImplementation((...args: unknown[]) => errs.push(args.map(String).join(" ")));
    try {
      for (const argv of [
        ["/u/blimp", "--channel", "", "hello"],
        ["/u/blimp", "--kind", "", "hello"],
      ]) {
        errs.length = 0;
        expect(await runStart(argv)).toBe(1);
        expect(errs[0]).toStartWith("blimpd start: usage:");
      }
    } finally {
      spy.mockRestore();
    }
  });

  test("overviewReport and readThreadReport validate arguments and throw descriptive errors", async () => {
    await expect(overviewReport({ dir: "   " })).rejects.toThrow("dir must not be empty");
    await expect(overviewReport({ channel: "" })).rejects.toThrow("channel must not be empty");
    await expect(readThreadReport("")).rejects.toThrow("session or conversation id is required");
    await expect(readThreadReport("   ")).rejects.toThrow("session or conversation id is required");
    await expect(readThreadReport("repo-1", 0)).rejects.toThrow("last must be an integer from 1 to 200");
    await expect(readThreadReport("repo-1", 201)).rejects.toThrow("last must be an integer from 1 to 200");
    await expect(readThreadReport("repo-1", 1.5)).rejects.toThrow("last must be an integer from 1 to 200");
    await expect(readThreadReport("11111111-1111-4111-8111-111111111111")).rejects.toThrow(
      "no conversation 11111111-1111-4111-8111-111111111111",
    );

    const errs: string[] = [];
    const spy = spyOn(console, "error").mockImplementation((...args: unknown[]) => errs.push(args.map(String).join(" ")));
    try {
      expect(await runRead([])).toBe(1);
      expect(errs[0]).toStartWith("blimpd read: usage:");
      errs.length = 0;
      expect(await runRead(["11111111-1111-4111-8111-111111111111"])).toBe(1);
      expect(errs[0]).toBe("blimpd read: no conversation 11111111-1111-4111-8111-111111111111");
    } finally {
      spy.mockRestore();
    }
  });
});
