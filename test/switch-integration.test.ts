import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { appendFileSync, chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chatData, chatMessage, closeChat, openChat } from "../src/chatsocket";
import { killSession, listSessions, type Session, zmxEnv, zmxPath } from "../src/sessions";
import { resetSwitcherForTests, startSwitch, type SwitchDeps, switchRevision } from "../src/switcher";
import { exitCloseCode } from "../src/terminal";
import { readThreads, recordSegment, setThreadEffort } from "../src/threads";

const until = async (fn: () => boolean | Promise<boolean>, what: string, ms = 5000) => {
  for (const end = Date.now() + ms; !(await fn()); await Bun.sleep(20)) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
  }
};

describe("terminal exitCloseCode", () => {
  test("returns 1012 switching when swapping, 4001 detached when alive, and 4000 ended otherwise", () => {
    expect(exitCloseCode(false, true)).toEqual({ code: 1012, reason: "switching" });
    expect(exitCloseCode(true, true)).toEqual({ code: 1012, reason: "switching" });
    expect(exitCloseCode(true, false)).toEqual({ code: 4001, reason: "detached" });
    expect(exitCloseCode(false, false)).toEqual({ code: 4000, reason: "ended" });
  });
});

describe("sessions + switcher + threads integration", () => {
  const dirs: string[] = [];
  const temp = (prefix = "blimp-si-") => {
    const d = mkdtempSync(join(tmpdir(), prefix));
    dirs.push(d);
    return d;
  };

  afterEach(() => {
    resetSwitcherForTests();
    while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
  });

  test("listSessions keeps swapping snapshot visible, attaches switchView, and preserves threadTitle", async () => {
    const root = temp();
    const blimp = join(root, "blimp");
    const claude = join(root, "claude");
    const agy = join(root, "agy");
    const proj = join(root, "proj");
    mkdirSync(blimp, { recursive: true });
    mkdirSync(join(claude, "sessions"), { recursive: true });
    mkdirSync(join(claude, "projects", "p"), { recursive: true });
    mkdirSync(agy, { recursive: true });
    mkdirSync(proj, { recursive: true });

    const prevSock = process.env.BLIMPD_SOCKET;
    process.env.BLIMPD_SOCKET = join(blimp, "blimpd.sock");
    try {
      const sid = "22222222-2222-2222-2222-222222222222";
      const transcript = join(claude, "projects", "p", `${sid}.jsonl`);
      writeFileSync(
        transcript,
        [
          JSON.stringify({ type: "user", uuid: "u1", timestamp: "2026-12-11T10:00:00Z", message: { content: "Read notes/2026-12-11/HANDOFF-a.md and do it" } }),
          JSON.stringify({ type: "assistant", uuid: "a1", timestamp: "2026-12-11T10:00:02Z", message: { model: "claude-opus-5-5", content: [{ type: "text", text: "ok" }] } }),
        ].join("\n") + "\n",
      );
      writeFileSync(join(claude, "sessions", "42.json"), JSON.stringify({ sessionId: sid, cwd: proj, status: "idle" }));

      // Preserves threadTitle when raw title starts with "Read notes/"
      recordSegment(
        "sess-a",
        { kind: "antigravity", harness: "antigravity", label: "AGY · Neon", endedAt: 1000, switchedTo: "Claude · Opus" },
        "Original Task Title",
      );
      const zmxOut = `  name=sess-a\tpid=42\tclients=0\tcreated=1700000000\tcwd=${proj}\tcmd=claude`;
      const listed = listSessions(claude, zmxOut, join(blimp, "status"), join(blimp, "memo.json"), {}, { since: 0, seen: {} }, {}, false, false, {}, {}, agy, join(blimp, "conv.json"), join(blimp, "markers.json"), join(blimp, "kinds.json"), {});
      expect(listed).toHaveLength(1);
      expect(listed[0].title).toBe("Original Task Title");

      // Also preserves threadTitle when raw title is empty or z.name (e.g. new agy session)
      writeFileSync(join(blimp, "session-kinds.json"), JSON.stringify({ "sess-b": "antigravity" }));
      recordSegment(
        "sess-b",
        { kind: "claude", harness: "claude", label: "Claude · Opus", endedAt: 1000, switchedTo: "AGY · Neon" },
        "Keep My Title",
      );
      const agyRows = listSessions(
        claude,
        `  name=sess-b\tpid=43\tclients=0\tcreated=1700000000\tcwd=${proj}\tcmd=agy`,
        join(blimp, "status"),
        join(blimp, "memo.json"),
        {},
        { since: 0, seen: {} },
        {},
        false,
        false,
        {},
        {},
        agy,
        join(blimp, "conv.json"),
        join(blimp, "markers.json"),
        join(blimp, "kinds.json"),
        {},
      );
      expect(agyRows[0].title).toBe("Keep My Title");

      // listSessions attaches effort from threads.json and preserves it on swapping snapshots
      setThreadEffort("sess-a", { level: "xhigh", at: 2000 });
      const withEff = listSessions(claude, zmxOut, join(blimp, "status"), join(blimp, "memo.json"), {}, { since: 0, seen: {} }, {}, false, false, {}, {}, agy, join(blimp, "conv.json"), join(blimp, "markers.json"), join(blimp, "kinds.json"), {});
      expect(withEff[0].effort).toBe("xhigh");

      // While swapping, listSessions includes swapping snapshot even when zmxOut is empty
      let releaseSwap!: () => void;
      const swapGate = new Promise<void>((r) => (releaseSwap = r));
      const snapSession: Session = { ...listed[0], model: "claude-opus-5-5" };
      const deps: SwitchDeps = {
        find: async () => snapSession,
        installed: async () => new Set(["claude"]),
        home: root,
        kindsFile: join(root, "no-kinds.json"),
        claudeDir: claude,
        launchFor: async () => ({ script: 'exec claude "$@"', args: ["claude", "--model", "sonnet", "--resume", sid] }),
        killSession: async () => {},
        startSession: async (d, o) => {
          await swapGate;
          return o?.name ?? "sess-a";
        },
      };
      const switchPromise = startSwitch("sess-a", { kind: "claude", model: "sonnet" }, deps);
      await until(() => listSessions(claude, "", join(blimp, "status"), join(blimp, "memo.json"), {}, { since: 0, seen: {} }, {}, false, false, {}, {}, agy).length === 1, "swapping snapshot in listSessions");
      const during = listSessions(claude, "", join(blimp, "status"), join(blimp, "memo.json"), {}, { since: 0, seen: {} }, {}, false, false, {}, {}, agy);
      expect(during[0].name).toBe("sess-a");
      expect(during[0].state).toBe("working");
      expect(during[0].effort).toBe("xhigh");
      expect(during[0].switch).toEqual({
        state: "swapping",
        targetKind: "claude",
        targetModel: "sonnet",
        targetEffort: "xhigh",
        targetLabel: "Claude · Sonnet",
        mode: "in-place",
      });

      releaseSwap();
      await switchPromise;
      const after = listSessions(claude, "", join(blimp, "status"), join(blimp, "memo.json"), {}, { since: 0, seen: {} }, {}, false, false, {}, {}, agy);
      expect(after).toEqual([]);
    } finally {
      if (prevSock === undefined) delete process.env.BLIMPD_SOCKET;
      else process.env.BLIMPD_SOCKET = prevSock;
    }
  });

  test("killSession forgets thread unless preserveThread is true", async () => {
    const zDir = mkdtempSync("/tmp/bz-kill-");
    chmodSync(zDir, 0o700);
    const root = temp("blimp-kill-");
    const blimp = join(root, "blimp");
    mkdirSync(blimp, { recursive: true });
    const prevZmx = process.env.ZMX_DIR;
    const prevSock = process.env.BLIMPD_SOCKET;
    process.env.ZMX_DIR = zDir;
    process.env.BLIMPD_SOCKET = join(blimp, "blimpd.sock");

    const name = `blimpunit-kill-${process.pid}`;
    try {
      Bun.spawnSync([zmxPath(), "attach", name, "cat"], { cwd: root, env: zmxEnv(), stdin: "ignore", stdout: "ignore", stderr: "ignore" });
      recordSegment(name, { kind: "claude", harness: "claude", label: "Claude · Opus", endedAt: 1000, switchedTo: "AGY · Neon" }, "Kept");
      await killSession(name, { preserveThread: true });
      expect(readThreads()[name]?.title).toBe("Kept");

      Bun.spawnSync([zmxPath(), "attach", name, "cat"], { cwd: root, env: zmxEnv(), stdin: "ignore", stdout: "ignore", stderr: "ignore" });
      await killSession(name);
      expect(readThreads()[name]).toBeUndefined();
    } finally {
      Bun.spawnSync([zmxPath(), "kill", name, "--force"], { env: zmxEnv(), stdin: "ignore", stdout: "ignore", stderr: "ignore" });
      if (prevZmx === undefined) delete process.env.ZMX_DIR;
      else process.env.ZMX_DIR = prevZmx;
      if (prevSock === undefined) delete process.env.BLIMPD_SOCKET;
      else process.env.BLIMPD_SOCKET = prevSock;
      rmSync(zDir, { recursive: true, force: true });
    }
  });

  test("chatsocket holds open during swapping, reloads stitched history on switchRevision, prefixes appends, and rejects input/answer while switching", async () => {
    const root = temp("blimp-cs-");
    const blimp = join(root, "blimp");
    const claude = join(root, "claude");
    const proj = join(root, "proj");
    mkdirSync(blimp, { recursive: true });
    mkdirSync(join(claude, "projects", "p"), { recursive: true });
    mkdirSync(proj, { recursive: true });

    const prevSock = process.env.BLIMPD_SOCKET;
    const prevClaude = process.env.CLAUDE_CONFIG_DIR;
    process.env.BLIMPD_SOCKET = join(blimp, "blimpd.sock");
    process.env.CLAUDE_CONFIG_DIR = claude;

    const name = `blimpunit-cs-${process.pid}`;
    const sid1 = "33333333-3333-3333-3333-333333333333";
    const sid2 = "44444444-4444-4444-4444-444444444444";
    const agyDir = join(root, "agy");
    const agyLogDir = join(agyDir, "brain", sid1, ".system_generated", "logs");
    mkdirSync(agyLogDir, { recursive: true });
    const log1 = join(agyLogDir, "transcript_full.jsonl");
    const log2 = join(claude, "projects", "p", `${sid2}.jsonl`);
    writeFileSync(
      log1,
      [
        JSON.stringify({ step_index: 1, type: "USER_INPUT", created_at: "2026-12-11T10:00:00Z", content: "<USER_REQUEST>\nfirst prompt\n</USER_REQUEST>" }),
        JSON.stringify({ step_index: 2, type: "PLANNER_RESPONSE", created_at: "2026-12-11T10:00:02Z", model: "gemini-4-neon-high", content: "first reply" }),
      ].join("\n") + "\n",
    );
    writeFileSync(
      log2,
      [
        JSON.stringify({ type: "user", uuid: "u2", timestamp: "2026-12-11T10:01:00Z", message: { content: "second prompt" } }),
      ].join("\n") + "\n",
    );

    const prevAgy = process.env.ANTIGRAVITY_APP_DATA_DIR;
    process.env.ANTIGRAVITY_APP_DATA_DIR = agyDir;

    let currentSession: Session | undefined = {
      name,
      pid: 100,
      clients: 0,
      created: 1700000000,
      dir: proj,
      cmd: "agy",
      kind: "antigravity",
      harness: "antigravity",
      chat: true,
      pill: { harness: "antigravity", text: "AGY · Neon" },
      sessionId: sid1,
      title: "Chat title",
      status: "idle",
      state: "done",
      unread: false,
      model: "gemini-4-neon-high",
    };

    const sent: any[] = [];
    let closed: { code: number; reason: string } | undefined;
    const ws: any = {
      data: {
        ...chatData(name, false),
        find: async () => currentSession,
      },
      send: (raw: string) => sent.push(JSON.parse(raw)),
      close: (code: number, reason: string) => (closed = { code, reason }),
    };

    try {
      await openChat(ws);
      expect(sent[0]).toMatchObject({ type: "history" });
      expect(sent[0].messages.map((m: any) => m.id)).toEqual(["s1", "s2"]);

      // Enter swapping state while find returns undefined -> socket must stay open
      let releaseSwap!: () => void;
      const swapGate = new Promise<void>((r) => (releaseSwap = r));
      const swPromise = startSwitch(
        name,
        { kind: "claude", model: "sonnet", skipHandoff: true },
        {
          find: async () => currentSession,
          installed: async () => new Set(["claude", "agy"]),
          home: root,
          kindsFile: join(root, "no-kinds.json"),
          claudeDir: claude,
          agyDir,
          launchFor: async () => ({ script: 'exec claude "$@"', args: ["claude", "--model", "sonnet"] }),
          killSession: async () => {
            currentSession = undefined;
          },
          startSession: async (_d, o) => {
            await swapGate;
            currentSession = {
              name,
              pid: 101,
              clients: 0,
              created: 1700000100,
              dir: proj,
              cmd: "claude",
              kind: "claude",
              harness: "claude",
              chat: true,
              pill: { harness: "claude", text: "Claude · Sonnet" },
              sessionId: sid2,
              transcript: log2,
              title: "Chat title",
              status: "idle",
              state: "done",
              unread: false,
              model: "claude-sonnet-5-5",
            };
            return o?.name ?? name;
          },
        },
      );

      // While swapping and currentSession === undefined, input & answer are rejected and tick does not close 4000
      await until(() => currentSession === undefined, "old session killed");
      await chatMessage(ws, JSON.stringify({ type: "input", id: "in-1", text: "hello" }));
      await chatMessage(ws, JSON.stringify({ type: "answer", id: "ans-1", at: 1, pick: 0, label: "Yes" }));
      expect(sent.filter((m) => m.type === "error")).toEqual([
        { type: "error", id: "in-1", error: "Switching models — try again in a moment" },
        { type: "error", id: "ans-1", error: "Switching models — try again in a moment" },
      ]);
      // Wait past at least one 4-tick find() cycle (1s+) while swapping
      await Bun.sleep(1150);
      expect(closed).toBeUndefined();

      // Finish swap -> switchRevision increments -> chatsocket resets and reloads stitched history
      releaseSwap();
      await swPromise;
      expect(switchRevision(name)).toBe(1);

      await until(() => sent.some((m) => m.type === "reset"), "chat reset after swap", 3000);
      await until(() => sent.filter((m) => m.type === "history").length === 2, "reloaded stitched history", 3000);
      const reloaded = sent.filter((m) => m.type === "history")[1];
      expect(reloaded.messages.map((m: any) => m.id)).toEqual(["s0:s1", "s0:s2", "seg-0-switch", "s1:u2"]);

      // Appended message on new log gets s1: prefix
      appendFileSync(
        log2,
        JSON.stringify({ type: "assistant", uuid: "a2", timestamp: "2026-12-11T10:01:05Z", message: { model: "claude-sonnet-5-5", content: [{ type: "text", text: "new reply" }] } }) + "\n",
      );
      await until(() => sent.some((m) => m.type === "append"), "appended message", 3000);
      expect(sent.find((m) => m.type === "append").messages.map((m: any) => m.id)).toEqual(["s1:a2#0"]);
    } finally {
      await closeChat(ws);
      if (prevAgy === undefined) delete process.env.ANTIGRAVITY_APP_DATA_DIR;
      else process.env.ANTIGRAVITY_APP_DATA_DIR = prevAgy;
      if (prevSock === undefined) delete process.env.BLIMPD_SOCKET;
      else process.env.BLIMPD_SOCKET = prevSock;
      if (prevClaude === undefined) delete process.env.CLAUDE_CONFIG_DIR;
      else process.env.CLAUDE_CONFIG_DIR = prevClaude;
    }
  });

  test("chatsocket immediately sends saved effort in meta frame (with or without scan) and yields to newer reply effort", async () => {
    const root = temp("blimp-cs-eff-");
    const blimp = join(root, "blimp");
    const claude = join(root, "claude");
    const agy = join(root, "agy");
    const proj = join(root, "proj");
    mkdirSync(blimp, { recursive: true });
    mkdirSync(join(claude, "projects", "p"), { recursive: true });
    mkdirSync(agy, { recursive: true });
    mkdirSync(proj, { recursive: true });

    const prevSock = process.env.BLIMPD_SOCKET;
    const prevClaude = process.env.CLAUDE_CONFIG_DIR;
    const prevAgy = process.env.ANTIGRAVITY_APP_DATA_DIR;
    process.env.BLIMPD_SOCKET = join(blimp, "blimpd.sock");
    process.env.CLAUDE_CONFIG_DIR = claude;
    process.env.ANTIGRAVITY_APP_DATA_DIR = agy;

    const threadsFile = join(blimp, "threads.json");
    const t0 = Date.parse("2026-12-11T10:00:00Z");

    // 1. Fresh/empty Antigravity chat (d.scan absent) with saved threadEffort emits meta immediately after history.
    const freshName = `blimpunit-fresh-eff-${process.pid}`;
    setThreadEffort(freshName, { level: "high", at: t0 }, "Fresh", threadsFile);
    const freshSent: any[] = [];
    const freshWs: any = {
      data: {
        ...chatData(freshName, true),
        threadsFile,
        find: async (): Promise<Session> => ({
          name: freshName,
          pid: 100,
          clients: 0,
          created: 1700000000,
          dir: proj,
          cmd: "agy",
          kind: "antigravity",
          harness: "antigravity",
          chat: true,
          pill: { harness: "antigravity", text: "AGY" },
          title: "Fresh",
          status: "idle",
          state: "done",
          unread: false,
        }),
      },
      send: (raw: string) => freshSent.push(JSON.parse(raw)),
      close() {},
    };

    // 2. Existing Claude chat whose transcript has an older reply (effort: "low" at t0), newer saved effort ("xhigh" at t0 + 5000),
    //    and then a newer assistant reply (effort: "medium" at t0 + 10000) that overrides saved effort.
    const claudeName = `blimpunit-cl-eff-${process.pid}`;
    const sid = "77777777-7777-7777-7777-777777777777";
    const log = join(claude, "projects", "p", `${sid}.jsonl`);
    writeFileSync(
      log,
      [
        JSON.stringify({ type: "user", uuid: "u1", timestamp: new Date(t0 - 1000).toISOString(), message: { content: "hi" } }),
        JSON.stringify({ type: "assistant", uuid: "a1", effort: "low", timestamp: new Date(t0).toISOString(), message: { model: "claude-opus-5-5", content: [{ type: "text", text: "reply 1" }] } }),
      ].join("\n") + "\n",
    );
    setThreadEffort(claudeName, { level: "xhigh", at: t0 + 5000 }, "Claude", threadsFile);
    const claudeSent: any[] = [];
    const claudeWs: any = {
      data: {
        ...chatData(claudeName, true),
        threadsFile,
        find: async (): Promise<Session> => ({
          name: claudeName,
          pid: 101,
          clients: 0,
          created: 1700000000,
          dir: proj,
          cmd: "claude",
          kind: "claude",
          harness: "claude",
          chat: true,
          pill: { harness: "claude", text: "Claude · Opus" },
          sessionId: sid,
          transcript: log,
          title: "Claude",
          status: "idle",
          state: "done",
          unread: false,
        }),
      },
      send: (raw: string) => claudeSent.push(JSON.parse(raw)),
      close() {},
    };

    try {
      await openChat(freshWs);
      expect(freshSent[0]).toEqual({ type: "history", messages: [] });
      expect(freshSent[1]).toEqual({ type: "meta", effort: "high" });

      await openChat(claudeWs);
      expect(claudeSent[0]?.type).toBe("history");
      expect(claudeSent[1]).toEqual({ type: "meta", effort: "xhigh" });

      appendFileSync(
        log,
        JSON.stringify({
          type: "assistant",
          uuid: "a2",
          effort: "medium",
          timestamp: new Date(t0 + 10_000).toISOString(),
          message: { model: "claude-opus-5-5", content: [{ type: "text", text: "reply 2" }] },
        }) + "\n",
      );
      await until(() => claudeSent.filter((m) => m.type === "meta").length >= 2, "meta yields to newer reply effort");
      expect(claudeSent.filter((m) => m.type === "meta").at(-1)).toEqual({ type: "meta", effort: "medium" });
    } finally {
      await closeChat(freshWs);
      await closeChat(claudeWs);
      if (prevAgy === undefined) delete process.env.ANTIGRAVITY_APP_DATA_DIR;
      else process.env.ANTIGRAVITY_APP_DATA_DIR = prevAgy;
      if (prevSock === undefined) delete process.env.BLIMPD_SOCKET;
      else process.env.BLIMPD_SOCKET = prevSock;
      if (prevClaude === undefined) delete process.env.CLAUDE_CONFIG_DIR;
      else process.env.CLAUDE_CONFIG_DIR = prevClaude;
    }
  });

  test("chatsocket serves Codex rollouts, emits ultra effort + cost meta, skips screen draft scraping, and names Codex when waiting", async () => {
    const root = temp("blimp-cs-codex-");
    const blimp = join(root, "blimp");
    const codex = join(root, "codex");
    const proj = join(root, "proj");
    mkdirSync(blimp, { recursive: true });
    mkdirSync(join(codex, "sessions", "2026", "12", "11"), { recursive: true });
    mkdirSync(proj, { recursive: true });

    const prevSock = process.env.BLIMPD_SOCKET;
    const prevCodex = process.env.CODEX_HOME;
    process.env.BLIMPD_SOCKET = join(blimp, "blimpd.sock");
    process.env.CODEX_HOME = codex;

    const name = `blimpunit-codex-${process.pid}`;
    const sid = "88888888-8888-8888-8888-888888888888";
    const rollout = join(codex, "sessions", "2026", "12", "11", `rollout-2026-12-11T10-00-00-${sid}.jsonl`);
    const t0 = "2026-12-11T10:00:00Z";
    const t1 = "2026-12-11T10:00:01Z";
    const t2 = "2026-12-11T10:00:02Z";
    writeFileSync(
      rollout,
      [
        JSON.stringify({ timestamp: t0, type: "turn_context", payload: { cwd: proj, model: "gpt-6-astra", effort: "ultra" } }),
        JSON.stringify({
          timestamp: t0,
          type: "event_msg",
          payload: { type: "item_completed", item: { type: "UserMessage", id: "xu1", content: [{ type: "input_text", text: "run tests" }] } },
        }),
        JSON.stringify({
          timestamp: t1,
          type: "response_item",
          payload: { type: "message", id: "xa1", role: "assistant", content: [{ type: "output_text", text: "All green." }] },
        }),
        JSON.stringify({
          timestamp: t2,
          type: "event_msg",
          payload: { type: "token_count", info: { total_token_usage: { input_tokens: 100_000, cached_input_tokens: 0, output_tokens: 0 } } },
        }),
      ].join("\n") + "\n",
    );

    let screenReads = 0;
    let currentSession: Session = {
      name,
      pid: 200,
      clients: 0,
      created: 1700000000,
      dir: proj,
      cmd: "codex",
      kind: "codex",
      harness: "codex",
      chat: true,
      pill: { harness: "codex", text: "Codex · GPT-6-Astra" },
      title: "Codex chat",
      status: "",
      state: "working",
      unread: false,
      model: "gpt-6-astra",
      effort: "ultra",
    };

    const sent: any[] = [];
    const ws: any = {
      data: {
        ...chatData(name, true),
        threadsFile: join(blimp, "threads.json"),
        hot: Date.now() + 60_000,
        screen: async () => {
          screenReads++;
          return "❯ fake prompt\n───\n";
        },
        find: async () => currentSession,
      },
      send: (raw: string) => sent.push(JSON.parse(raw)),
      close() {},
    };

    try {
      // Fresh Codex session before sessionId is known serves empty history (served === true)
      await openChat(ws);
      expect(sent[0]).toEqual({ type: "history", messages: [] });

      // Once sessionId appears, socket resets and loads rollout transcript + meta (ultra + $1.00 cost)
      currentSession = { ...currentSession, sessionId: sid, transcript: rollout, state: "done" };
      await until(() => sent.some((m) => m.type === "reset"), "codex reset after sessionId");
      await until(() => sent.filter((m) => m.type === "history").length >= 2, "codex history loaded");
      const hist = sent.filter((m) => m.type === "history").at(-1);
      expect(hist.messages.map((m: any) => [m.id, m.role, m.text])).toEqual([
        ["xu1", "user", "run tests"],
        ["xa1", "assistant", "All green."],
      ]);
      await until(() => sent.some((m) => m.type === "meta" && m.effort === "ultra"), "codex meta frame");
      const meta = sent.filter((m) => m.type === "meta").at(-1);
      expect(meta.effort).toBe("ultra");
      expect(meta.cost).toBeCloseTo(1.0, 6);

      // Appended Codex tool call maps to Blimp common name and skips screen scraping
      appendFileSync(
        rollout,
        JSON.stringify({
          timestamp: "2026-12-11T10:00:05Z",
          type: "response_item",
          payload: { type: "function_call", call_id: "xc1", name: "exec_command", arguments: '{"cmd":"bun test"}' },
        }) + "\n",
      );
      await until(() => sent.some((m) => m.type === "append"), "codex append");
      expect(sent.find((m) => m.type === "append").messages[0]).toMatchObject({ id: "xc1", role: "tool", name: "Bash", summary: "Ran `bun test`" });
      expect(screenReads).toBe(0);
      expect(sent.some((m) => m.type === "draft" || m.type === "queued")).toBe(false);

      // Waiting Codex session refuses chat input with "Codex is asking something. Answer it first."
      const keys: string[] = [];
      Object.assign(ws.data.typist, { proc: { exitCode: null, terminal: { write: (k: string) => keys.push(k) }, kill() {} }, typed: true });
      currentSession = { ...currentSession, state: "waiting" };
      await chatMessage(ws, JSON.stringify({ type: "input", id: "cx-in-1", text: "hello" }));
      expect(keys).toEqual([]);
      expect(sent.at(-1)).toEqual({ type: "error", id: "cx-in-1", error: "Codex is asking something. Answer it first." });
    } finally {
      await closeChat(ws);
      if (prevCodex === undefined) delete process.env.CODEX_HOME;
      else process.env.CODEX_HOME = prevCodex;
      if (prevSock === undefined) delete process.env.BLIMPD_SOCKET;
      else process.env.BLIMPD_SOCKET = prevSock;
    }
  });
});

describe("blimpd HTTP + WebSocket switch routes", () => {
  const tmp = mkdtempSync(join(tmpdir(), "blimp-sw-srv-"));
  const zDir = mkdtempSync("/tmp/bz-swsrv-");
  chmodSync(zDir, 0o700);
  const sock = join(tmp, "blimpd.sock");
  const fakeHome = join(tmp, "home");
  const claudeDir = join(tmp, "claude");
  const agyDir = join(tmp, "agy");
  let projDir = join(fakeHome, "proj");
  const binDir = join(tmp, "bin");
  const fakeShell = join(tmp, "fake-shell");
  const env: Record<string, string | undefined> = {
    ...process.env,
    HOME: fakeHome,
    ZMX_DIR: zDir,
    BLIMPD_SOCKET: sock,
    CLAUDE_CONFIG_DIR: claudeDir,
    ANTIGRAVITY_APP_DATA_DIR: agyDir,
    CODEX_HOME: join(tmp, "codex"),
  };
  delete env.ZMX_SESSION;

  let server: ReturnType<typeof Bun.spawn>;
  let token = "";
  const createdSessions: string[] = [];

  const api = (path: string, init: RequestInit = {}) =>
    fetch(`http://blimpd${path}`, {
      ...init,
      unix: sock,
      headers: { Authorization: `Bearer ${token}`, ...(init.headers as any) },
    } as any);

  function openSocket(path: string) {
    const ws = new WebSocket(`ws+unix://${sock}:${path}${path.includes("?") ? "&" : "?"}token=${token}`);
    ws.binaryType = "arraybuffer";
    const s = { ws, text: "", messages: [] as any[], closed: undefined as undefined | { code: number; reason: string } };
    ws.onmessage = (e) => {
      if (typeof e.data === "string") s.messages.push(JSON.parse(e.data));
      else s.text += new TextDecoder().decode(e.data);
    };
    ws.onclose = (e) => (s.closed = { code: e.code, reason: e.reason });
    return new Promise<typeof s>((res, rej) => {
      ws.onopen = () => res(s);
      ws.onerror = () => rej(new Error(`ws ${path} failed`));
    });
  }

  beforeAll(async () => {
    for (const d of [fakeHome, claudeDir, join(claudeDir, "sessions"), join(claudeDir, "projects"), agyDir, projDir, binDir, join(fakeHome, ".config", "zai")]) {
      mkdirSync(d, { recursive: true });
    }
    projDir = realpathSync(projDir);
    writeFileSync(join(fakeHome, ".config", "zai", "key"), "zai-server-test-key-0123456");
    writeFileSync(join(tmp, "config.json"), JSON.stringify({ names: false }));

    writeFileSync(
      fakeShell,
      `#!/bin/sh
[ "$1" = -l ] && shift
[ "$1" = -i ] && shift
[ "$1" = -c ] && shift && exec /bin/sh -c "$@"
echo "fake-shell"
exec cat
`,
      { mode: 0o755 },
    );

    for (const cmd of ["claude", "agy"]) {
      writeFileSync(
        join(binDir, cmd),
        `#!/bin/sh
echo "fake-${cmd} args:[$*]"
exec cat
`,
        { mode: 0o755 },
      );
    }

    server = Bun.spawn(["bun", join(import.meta.dir, "..", "src", "main.ts"), "serve"], {
      env: { ...env, SHELL: fakeShell, PATH: `${binDir}:${env.PATH}` },
      stdout: "pipe",
      stderr: "inherit",
    });
    await until(() => {
      try {
        return statSync(sock).isSocket() && !!(token = readFileSync(join(tmp, "token"), "utf8").trim());
      } catch {
        return false;
      }
    }, "blimpd switch test server");
  });

  afterAll(async () => {
    server?.kill();
    await Promise.all(createdSessions.map((n) => Bun.spawn([zmxPath(), "kill", n, "--force"], { env, stdin: "ignore", stdout: "ignore", stderr: "ignore" }).exited));
    rmSync(tmp, { recursive: true, force: true });
    rmSync(zDir, { recursive: true, force: true });
  }, 20000);

  test("GET /models returns installed switch groups and efforts map", async () => {
    const r = await api("/models");
    expect(r.status).toBe(200);
    const body = (await r.json()) as { groups: { harness: string; options: any[] }[]; efforts: Record<string, string[]> };
    expect(body.groups.map((g) => g.harness)).toEqual(["claude", "antigravity", "glm"]);
    expect(body.efforts).toEqual({
      claude: ["low", "medium", "high", "xhigh", "max"],
      antigravity: ["low", "medium", "high", "xhigh", "max"],
      codex: ["low", "medium", "high", "xhigh", "max", "ultra", "persistent"],
      glm: [],
    });
  });

  test("switch validation (400/404), in-place switch + chat reload + terminal 1012, and cancel/answer 409", async () => {
    // 404 missing session
    expect((await api("/sessions/no-such-session/switch", { method: "POST", body: JSON.stringify({ kind: "claude", model: "sonnet" }) })).status).toBe(404);
    expect((await api("/sessions/no-such-session/switch", { method: "DELETE" })).status).toBe(404);

    // 400 on shell session
    const shellName = `blimpsw-sh-${process.pid}`;
    createdSessions.push(shellName);
    Bun.spawnSync([zmxPath(), "attach", shellName, "sh"], { env, cwd: projDir, stdin: "ignore", stdout: "ignore", stderr: "ignore" });
    await until(async () => {
      const list = (await (await api("/sessions")).json()) as any[];
      return list.some((s) => s.name === shellName);
    }, "shell session listed");
    expect((await api(`/sessions/${shellName}/switch`, { method: "POST", body: JSON.stringify({ kind: "claude", model: "sonnet" }) })).status).toBe(400);

    // Start a Claude session with a live zmx pid + transcript so it can switch in place and via handoff
    const customName = `cl-${process.pid}`;
    const sid = "55555555-5555-5555-5555-555555555555";
    const startRes = await api("/sessions", { method: "POST", body: JSON.stringify({ dir: projDir, name: customName, kind: "claude", model: "opus" }) });
    expect(startRes.status).toBe(201);
    const { name } = (await startRes.json()) as { name: string };
    createdSessions.push(name);

    // Link session pid to transcript
    const projEnc = projDir.replace(/[^A-Za-z0-9]/g, "-");
    const tDir = join(claudeDir, "projects", projEnc);
    mkdirSync(tDir, { recursive: true });
    const transcript = join(tDir, `${sid}.jsonl`);
    writeFileSync(
      transcript,
      [
        JSON.stringify({ type: "user", uuid: "u1", timestamp: "2026-12-11T10:00:00Z", message: { content: "work on bug" } }),
        JSON.stringify({
          type: "assistant",
          uuid: "a1",
          timestamp: "2026-12-11T10:00:02Z",
          message: { model: "claude-opus-5-5", usage: { input_tokens: 10, output_tokens: 5 }, content: [{ type: "text", text: "working" }] },
        }),
      ].join("\n") + "\n",
    );
    await until(async () => {
      const rows = (await (await api("/sessions")).json()) as any[];
      const row = rows.find((s) => s.name === name);
      if (!row || row.pid <= 0) return false;
      writeFileSync(join(claudeDir, "sessions", `${row.pid}.json`), JSON.stringify({ sessionId: sid, cwd: projDir, status: "idle" }));
      return true;
    }, "claude session pid");

    await until(async () => {
      const rows = (await (await api("/sessions")).json()) as any[];
      return rows.find((s) => s.name === name)?.model === "claude-opus-5-5";
    }, "session model loaded");

    // 400 on bad target kind / invalid model
    expect((await api(`/sessions/${name}/switch`, { method: "POST", body: JSON.stringify({ kind: "codex" }) })).status).toBe(400);
    expect((await api(`/sessions/${name}/switch`, { method: "POST", body: JSON.stringify({ kind: "claude", model: "-bad" }) })).status).toBe(400);

    // 200 unchanged when requesting current model
    const unchanged = await api(`/sessions/${name}/switch`, { method: "POST", body: JSON.stringify({ kind: "claude", model: "opus" }) });
    expect(unchanged.status).toBe(200);
    expect(await unchanged.json()).toEqual({ status: "unchanged" });

    // Open terminal attach + chat WebSocket (with ?draft=1) before switching
    const term = await openSocket(`/sessions/${name}/attach?cols=80&rows=24`);
    const chat = await openSocket(`/sessions/${name}/chat?draft=1`);
    await until(() => chat.messages.some((m) => m.type === "history"), "initial chat history");

    // Effort-only switch via HTTP (omits kind & model): switches in place, sends meta effort immediately, records notice
    const effRes = await api(`/sessions/${name}/switch`, { method: "POST", body: JSON.stringify({ effort: "high" }) });
    expect(effRes.status).toBe(202);
    expect(await effRes.json()).toMatchObject({ state: "swapping", targetKind: "claude", targetEffort: "high", mode: "in-place" });

    await until(() => !!term.closed, "terminal close during effort swap");
    expect(term.closed).toEqual({ code: 1012, reason: "switching" });

    await until(() => chat.messages.some((m) => m.type === "reset"), "chat reset after effort switch");
    await until(() => chat.messages.filter((m) => m.type === "history").length >= 2, "chat reload after effort switch");
    await until(() => chat.messages.some((m) => m.type === "meta" && m.effort === "high"), "meta frame with saved effort");
    const histEff = chat.messages.filter((m) => m.type === "history").at(-1);
    expect(histEff.messages.some((m: any) => m.role === "notice" && m.kind === "switch" && m.inPlace && m.text === "Effort set to High")).toBe(true);

    // Repeating same effort returns 200 unchanged; requesting effort on GLM returns 400
    expect((await api(`/sessions/${name}/switch`, { method: "POST", body: JSON.stringify({ effort: "high" }) })).status).toBe(200);
    expect((await api(`/sessions/${name}/switch`, { method: "POST", body: JSON.stringify({ kind: "claude-glm", model: "GLM-5.3", effort: "high" }) })).status).toBe(400);

    // Re-link new pid to transcript before model switch
    await until(async () => {
      const rows = (await (await api("/sessions")).json()) as any[];
      const row = rows.find((s) => s.name === name);
      if (!row || row.pid <= 0) return false;
      expect(row.effort).toBe("high");
      writeFileSync(join(claudeDir, "sessions", `${row.pid}.json`), JSON.stringify({ sessionId: sid, cwd: projDir, status: "idle" }));
      return true;
    }, "re-linked new pid after effort switch");

    const term2 = await openSocket(`/sessions/${name}/attach?cols=80&rows=24`);

    // In-place switch Claude Opus -> Sonnet: terminal closes with 1012 switching, chat stays open & reloads with inline notice
    const swRes = await api(`/sessions/${name}/switch`, { method: "POST", body: JSON.stringify({ kind: "claude", model: "sonnet" }) });
    expect(swRes.status).toBe(202);

    await until(() => !!term2.closed, "terminal close during swap");
    expect(term2.closed).toEqual({ code: 1012, reason: "switching" });

    await until(() => chat.messages.filter((m) => m.type === "reset").length >= 2, "chat reset after in-place switch");
    await until(() => chat.messages.filter((m) => m.type === "history").length >= 3, "chat stitched reload");
    const hist2 = chat.messages.filter((m) => m.type === "history").at(-1);
    expect(hist2.messages.some((m: any) => m.role === "notice" && m.kind === "switch" && m.inPlace && m.text === "Switched to Claude · Sonnet")).toBe(true);

    // Re-link new pid to transcript so cross-harness switch can test writing state + answer 409 + cancel
    await until(async () => {
      const rows = (await (await api("/sessions")).json()) as any[];
      const row = rows.find((s) => s.name === name);
      if (!row || row.pid <= 0) return false;
      writeFileSync(join(claudeDir, "sessions", `${row.pid}.json`), JSON.stringify({ sessionId: sid, cwd: projDir, status: "idle" }));
      return true;
    }, "re-linked new pid");

    await until(async () => {
      const rows = (await (await api("/sessions")).json()) as any[];
      return rows.find((s) => s.name === name)?.sessionId === sid;
    }, "new session linked");

    // Cross-harness switch enters writing state, rejects /answer and overlapping /switch with 409, and DELETE cancels
    const cross = await api(`/sessions/${name}/switch`, { method: "POST", body: JSON.stringify({ kind: "antigravity", model: "gemini-4-neon" }) });
    expect(cross.status).toBe(202);
    expect(await cross.json()).toMatchObject({ state: "writing", targetKind: "antigravity", targetModel: "gemini-4-neon" });

    const ansDuring = await api(`/sessions/${name}/answer`, { method: "POST", body: JSON.stringify({ stop: true }) });
    expect(ansDuring.status).toBe(409);
    expect((await ansDuring.json()).error).toBe("Switching models — try again in a moment");

    const swDuring = await api(`/sessions/${name}/switch`, { method: "POST", body: JSON.stringify({ kind: "claude", model: "haiku" }) });
    expect(swDuring.status).toBe(409);

    const del = await api(`/sessions/${name}/switch`, { method: "DELETE" });
    expect(del.status).toBe(204);
    expect((await api(`/sessions/${name}/switch`, { method: "DELETE" })).status).toBe(404);

    // Cross-harness with skipHandoff: true creates a segment divider and keeps chat connected, then DELETE /sessions/:name removes threads.json entry
    const skip = await api(`/sessions/${name}/switch`, {
      method: "POST",
      body: JSON.stringify({ kind: "antigravity", model: "gemini-4-neon", skipHandoff: true }),
    });
    expect(skip.status).toBe(202);
    await until(() => chat.messages.filter((m) => m.type === "history").length >= 4, "chat stitched reload after cross-harness switch");
    const hist3 = chat.messages.filter((m) => m.type === "history").at(-1);
    expect(hist3.messages.some((m: any) => m.role === "notice" && m.kind === "switch" && m.text === "Switched to AGY · Neon" && !m.inPlace)).toBe(true);
    expect(readThreads(join(tmp, "threads.json"))[name]?.segments).toHaveLength(1);
    expect(readThreads(join(tmp, "threads.json"))[name]?.effort?.level).toBe("high");

    const killRes = await api(`/sessions/${name}`, { method: "DELETE" });
    expect(killRes.status).toBe(204);
    expect(readThreads(join(tmp, "threads.json"))[name]).toBeUndefined();

    chat.ws.close();
  }, 20000);
});
