import { afterEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HttpError } from "../src/files";
import { agyReplyEvent, codexReplyEvent, handoffText, readNewLines } from "../src/handoff";
import { listSessions, type Session } from "../src/sessions";
import {
  allSwappingSnapshots,
  cancelSwitch,
  isSwapping,
  isSwitching,
  resetSwitcherForTests,
  startSwitch,
  swappingSnapshot,
  switchRevision,
  switchStrategy,
  switchView,
  type SwitchDeps,
} from "../src/switcher";
import { readThreads, setThreadEffort, threadEffort, threadModel } from "../src/threads";

const dirs: string[] = [];
function tempDir(prefix = "blimp-sw-"): string {
  const d = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(d);
  return d;
}

function makeFakeBinDir(root: string): { bin: string; shell: string } {
  const bin = join(root, "bin");
  mkdirSync(bin, { recursive: true });
  for (const name of ["claude", "agy"]) {
    const p = join(bin, name);
    writeFileSync(p, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  }
  const shell = join(root, "fake-shell.sh");
  writeFileSync(
    shell,
    `#!/bin/sh
PATH="${bin}:$PATH"
export PATH
shift
exec /bin/sh "$@"
`,
    { mode: 0o755 },
  );
  return { bin, shell };
}

function baseSession(overrides: Partial<Session> = {}): Session {
  return {
    name: "proj-100000",
    pid: 1234,
    clients: 0,
    created: 1700000000,
    dir: "/tmp/proj",
    cmd: "claude",
    kind: "claude",
    harness: "claude",
    chat: true,
    pill: { harness: "claude", text: "Claude · Opus" },
    sessionId: "11111111-1111-1111-1111-111111111111",
    title: "Fix login flow",
    status: "idle",
    state: "done",
    unread: false,
    model: "claude-opus-5-5",
    ...overrides,
  };
}

const until = async (fn: () => boolean, what: string, ms = 3000) => {
  for (const end = Date.now() + ms; !fn(); await Bun.sleep(10)) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
  }
};

afterEach(() => {
  resetSwitcherForTests();
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

describe("agyReplyEvent, codexReplyEvent, and readNewLines", () => {
  test("recognizes USER_INPUT handoff prompt and PLANNER_RESPONSE reply", () => {
    const prompt = handoffText(new Date("2026-12-11T10:00:00Z"));
    expect(agyReplyEvent(JSON.stringify({ step_index: 1, type: "USER_INPUT", content: `<USER_REQUEST>\n${prompt}\n</USER_REQUEST>` }))).toEqual({ asked: true });
    expect(agyReplyEvent(JSON.stringify({ step_index: 2, type: "USER_INPUT", content: prompt }))).toEqual({ asked: true });
    expect(agyReplyEvent(JSON.stringify({ step_index: 3, type: "USER_INPUT", content: "hello" }))).toBeUndefined();
    expect(agyReplyEvent(JSON.stringify({ step_index: 4, type: "SYSTEM_MESSAGE", content: prompt }))).toBeUndefined();
    expect(agyReplyEvent(JSON.stringify({ step_index: 5, type: "GENERIC", content: prompt }))).toBeUndefined();
    expect(agyReplyEvent(JSON.stringify({ step_index: 6, type: "PLANNER_RESPONSE", content: "notes/2026-12-11/HANDOFF-a.md" }))).toEqual({
      reply: "notes/2026-12-11/HANDOFF-a.md",
    });
    expect(agyReplyEvent(JSON.stringify({ step_index: 7, type: "PLANNER_RESPONSE", content: "  ", tool_calls: [{ name: "write_file" }] }))).toBeUndefined();
    expect(agyReplyEvent("{bad json")).toBeUndefined();
  });

  test("codexReplyEvent matches UserMessage with MARK and assistant response_item messages", () => {
    const prompt = handoffText(new Date("2026-12-11T10:00:00Z"));
    expect(
      codexReplyEvent(
        JSON.stringify({
          type: "event_msg",
          payload: { type: "item_completed", item: { type: "UserMessage", content: [{ type: "input_text", text: prompt }] } },
        }),
      ),
    ).toEqual({ asked: true });
    // Wrapper user response_item or tool output containing MARK does not count as asked.
    expect(
      codexReplyEvent(
        JSON.stringify({
          type: "response_item",
          payload: { type: "message", role: "user", content: [{ type: "input_text", text: prompt }] },
        }),
      ),
    ).toBeUndefined();
    expect(
      codexReplyEvent(
        JSON.stringify({
          type: "response_item",
          payload: { type: "function_call_output", call_id: "c1", output: prompt },
        }),
      ),
    ).toBeUndefined();
    expect(
      codexReplyEvent(
        JSON.stringify({
          type: "event_msg",
          payload: { type: "item_completed", item: { type: "UserMessage", content: [{ type: "input_text", text: "hello" }] } },
        }),
      ),
    ).toBeUndefined();
    expect(
      codexReplyEvent(
        JSON.stringify({
          type: "response_item",
          payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: "notes/2026-12-11/HANDOFF-codex.md" }] },
        }),
      ),
    ).toEqual({ reply: "notes/2026-12-11/HANDOFF-codex.md" });
    expect(
      codexReplyEvent(
        JSON.stringify({
          type: "response_item",
          payload: { type: "message", role: "assistant", content: [{ type: "text", text: "   " }] },
        }),
      ),
    ).toBeUndefined();
    expect(codexReplyEvent("{bad json")).toBeUndefined();
  });

  test("readNewLines reads only complete lines and returns updated byte offset", () => {
    const dir = tempDir();
    const file = join(dir, "log.jsonl");
    writeFileSync(file, '{"a":1}\n{"b":');
    const r1 = readNewLines(file, 0);
    expect(r1.lines).toEqual(['{"a":1}']);
    appendFileSync(file, '2}\n');
    const r2 = readNewLines(file, r1.offset);
    expect(r2.lines).toEqual(['{"b":2}']);
    expect(readNewLines(file, r2.offset).lines).toEqual([]);
  });
});

describe("switchStrategy", () => {
  test("selects direct for empty chat, in-place for same harness, handoff for cross-harness", () => {
    expect(switchStrategy({ kind: "claude", harness: "claude", empty: true }, { kind: "antigravity", harness: "antigravity" })).toBe("direct");
    expect(switchStrategy({ kind: "claude", harness: "claude", empty: true }, { kind: "claude", harness: "claude" })).toBe("direct");

    expect(switchStrategy({ kind: "claude", harness: "claude", empty: false }, { kind: "claude", harness: "claude" })).toBe("in-place");
    expect(switchStrategy({ kind: "claude", harness: "claude", empty: false }, { kind: "claude-glm", harness: "glm" })).toBe("in-place");
    expect(switchStrategy({ kind: "claude-glm", harness: "glm", empty: false }, { kind: "claude", harness: "claude" })).toBe("in-place");
    expect(switchStrategy({ kind: "antigravity", harness: "antigravity", empty: false }, { kind: "antigravity", harness: "antigravity" })).toBe("in-place");
    expect(switchStrategy({ kind: "codex", harness: "codex", empty: false }, { kind: "codex", harness: "codex" })).toBe("in-place");

    expect(switchStrategy({ kind: "claude", harness: "claude", empty: false }, { kind: "antigravity", harness: "antigravity" })).toBe("handoff");
    expect(switchStrategy({ kind: "claude-glm", harness: "glm", empty: false }, { kind: "antigravity", harness: "antigravity" })).toBe("handoff");
    expect(switchStrategy({ kind: "antigravity", harness: "antigravity", empty: false }, { kind: "claude", harness: "claude" })).toBe("handoff");
    expect(switchStrategy({ kind: "codex", harness: "codex", empty: false }, { kind: "claude", harness: "claude" })).toBe("handoff");
    expect(switchStrategy({ kind: "codex", harness: "codex", empty: false }, { kind: "antigravity", harness: "antigravity" })).toBe("handoff");
    expect(switchStrategy({ kind: "claude", harness: "claude", empty: false }, { kind: "codex", harness: "codex" })).toBe("handoff");
    expect(switchStrategy({ kind: "claude", harness: "claude", empty: false }, { kind: "antigravity", harness: "antigravity" }, true)).toBe("direct");
    expect(switchStrategy({ kind: "codex", harness: "codex", empty: false }, { kind: "claude", harness: "claude" }, true)).toBe("direct");
  });
});

describe("switcher state machine", () => {
  function setupEnv(
    opts: {
      agy?: boolean;
      codex?: boolean;
      withCodex?: boolean;
      empty?: boolean;
      kind?: string;
      harness?: "claude" | "glm" | "antigravity" | "codex";
      model?: string;
      effort?: string;
      sessionId?: string;
    } = {},
  ) {
    const root = tempDir("blimp-sw-env-");
    const home = join(root, "home");
    const proj = join(root, "proj");
    const claude = join(root, "claude");
    const agy = join(root, "agy");
    const codex = join(home, ".codex");
    mkdirSync(home, { recursive: true });
    mkdirSync(proj, { recursive: true });
    mkdirSync(join(claude, "projects", "p"), { recursive: true });
    mkdirSync(join(agy, "brain"), { recursive: true });
    mkdirSync(join(codex, "sessions"), { recursive: true });
    mkdirSync(join(home, ".config", "zai"), { recursive: true });
    writeFileSync(join(home, ".config", "zai", "key"), "zai-test-key-0123456789");
    if (opts.codex || opts.withCodex) {
      writeFileSync(join(codex, "auth.json"), "{}");
    }

    const kindsPath = join(root, "kinds.json");
    const threadsPath = join(root, "threads.json");
    const sid = opts.sessionId === "" ? undefined : (opts.sessionId ?? "11111111-1111-1111-1111-111111111111");
    let transcript: string | undefined;
    if (sid && opts.codex) {
      transcript = join(codex, "sessions", `rollout-2026-12-11T10-00-00-${sid}.jsonl`);
      writeFileSync(
        transcript,
        opts.empty
          ? ""
          : [
              JSON.stringify({ timestamp: "2026-12-11T10:00:00Z", type: "turn_context", payload: { cwd: proj, model: opts.model ?? "gpt-6.2-astra" } }),
              JSON.stringify({
                timestamp: "2026-12-11T10:00:01Z",
                type: "event_msg",
                payload: { type: "item_completed", item: { type: "UserMessage", id: "u1", content: [{ type: "input_text", text: "hi" }] } },
              }),
              JSON.stringify({
                timestamp: "2026-12-11T10:00:02Z",
                type: "response_item",
                payload: { type: "message", id: "a1", role: "assistant", content: [{ type: "output_text", text: "hello" }] },
              }),
            ].join("\n") + "\n",
      );
    } else if (sid && !opts.agy) {
      transcript = join(claude, "projects", "p", `${sid}.jsonl`);
      writeFileSync(
        transcript,
        opts.empty
          ? ""
          : [
              JSON.stringify({ type: "user", uuid: "u1", timestamp: "2026-12-11T10:00:00Z", message: { content: "hi" } }),
              JSON.stringify({ type: "assistant", uuid: "a1", timestamp: "2026-12-11T10:00:02Z", message: { model: "claude-opus-5-5", content: [{ type: "text", text: "hello" }] } }),
            ].join("\n") + "\n",
      );
    } else if (sid && opts.agy) {
      const logDir = join(agy, "brain", sid, ".system_generated", "logs");
      mkdirSync(logDir, { recursive: true });
      transcript = join(logDir, "transcript_full.jsonl");
      writeFileSync(
        transcript,
        opts.empty
          ? ""
          : [
              JSON.stringify({ step_index: 0, type: "USER_INPUT", created_at: "2026-12-11T10:00:00Z", content: "<USER_REQUEST>\nhi\n</USER_REQUEST>" }),
              JSON.stringify({ step_index: 1, type: "PLANNER_RESPONSE", created_at: "2026-12-11T10:00:02Z", model: "gemini-4-neon-high", content: "hello" }),
            ].join("\n") + "\n",
      );
    }

    const harness = opts.harness ?? (opts.codex ? "codex" : opts.agy ? "antigravity" : "claude");
    const kind = opts.kind ?? (opts.codex ? "codex" : opts.agy ? "antigravity" : "claude");
    let session: Session | undefined = baseSession({
      dir: proj,
      kind,
      harness,
      model: opts.model ?? (opts.codex ? "gpt-6.2-astra" : opts.agy ? "gemini-4-neon-high" : "claude-opus-5-5"),
      ...(opts.effort && { effort: opts.effort }),
      pill: { harness, text: opts.codex ? "Codex · GPT-6.2-Astra" : opts.agy ? "AGY · Neon" : "Claude · Opus" },
      sessionId: sid,
      transcript: opts.agy || opts.codex ? undefined : transcript,
    });

    const kills: { name: string; opts?: { preserveThread?: boolean } }[] = [];
    const starts: { dir: string; opts: any }[] = [];
    const typed: { name: string; text: string; enter: boolean }[] = [];
    const interrupts: string[] = [];
    let changes = 0;

    const deps: SwitchDeps = {
      find: async () => session,
      installed: async () => new Set(opts.codex || opts.withCodex ? ["claude", "agy", "codex"] : ["claude", "agy"]),
      home,
      kindsFile: kindsPath,
      claudeDir: claude,
      agyDir: agy,
      codexDir: codex,
      threadsFile: threadsPath,
      launchFor: async (k, resume, h, f, _b, lo) => {
        if (k === "codex") {
          const allow = !resume || !!lo?.overrideModelOnResume;
          return {
            script: 'exec codex "$@"',
            args: [
              "codex",
              ...(resume ? ["resume"] : []),
              ...(allow && lo?.model ? ["-m", lo.model] : []),
              ...(allow && lo?.effort ? ["-c", `model_reasoning_effort=${JSON.stringify(lo.effort)}`] : []),
              ...(resume ? [resume] : []),
            ],
          };
        }
        if (k === "antigravity") {
          return {
            script: 'exec agy "$@"',
            args: [
              "agy",
              ...((!resume || lo?.overrideModelOnResume) && lo?.model ? ["--model", lo.model] : []),
              ...((!resume || lo?.overrideModelOnResume) && lo?.effort ? ["--effort", lo.effort] : []),
              ...(resume ? ["--resume", resume] : []),
            ],
          };
        }
        if (k === "claude-glm") {
          const m = ((!resume || lo?.overrideModelOnResume) && lo?.model) || "GLM-5.3";
          return {
            script: `export ANTHROPIC_MODEL='${m}'; exec claude "$@"`,
            args: ["claude", ...(resume ? ["--resume", resume] : [])],
            env: { BLIMP_ZAI_TOKEN: "zai-test-key-0123456789" },
          };
        }
        return {
          script: 'exec claude "$@"',
          args: [
            "claude",
            ...((!resume || lo?.overrideModelOnResume) && lo?.model ? ["--model", lo.model] : []),
            ...((!resume || lo?.overrideModelOnResume) && lo?.effort ? ["--effort", lo.effort] : []),
            ...(resume ? ["--resume", resume] : []),
          ],
        };
      },
      killSession: async (n, o) => {
        kills.push({ name: n, opts: o });
        expect(isSwapping(n)).toBe(true);
        expect(swappingSnapshot(n)?.name).toBe(n);
        expect(allSwappingSnapshots().map((s) => s.name)).toContain(n);
      },
      startSession: async (d, o) => {
        starts.push({ dir: d, opts: o });
        expect(isSwapping(o.name)).toBe(true);
        return o.name;
      },
      typeInto: async (n, text, o) => {
        typed.push({ name: n, text, enter: o.enter });
      },
      interrupt: async (n) => {
        interrupts.push(n);
      },
      pollIntervalMs: 15,
      handoffTimeoutMs: 500,
      onChange: () => {
        changes++;
      },
    };

    return {
      root,
      home,
      proj,
      claude,
      agy,
      threadsPath,
      transcript,
      sid,
      getSession: () => session,
      setSession: (s: Session | undefined) => {
        session = s;
      },
      kills,
      starts,
      typed,
      interrupts,
      getChanges: () => changes,
      deps,
    };
  }

  test("same-harness Claude Opus -> Sonnet switches in place with --resume and --model", async () => {
    const env = setupEnv();
    const res = await startSwitch("proj-100000", { kind: "claude", model: "sonnet" }, env.deps);
    expect(res).toEqual({
      state: "swapping",
      targetKind: "claude",
      targetModel: "sonnet",
      targetLabel: "Claude · Sonnet",
      mode: "in-place",
    });
    expect(env.typed).toEqual([]);
    expect(env.kills).toEqual([{ name: "proj-100000", opts: { preserveThread: true } }]);
    expect(env.starts).toHaveLength(1);
    expect(env.starts[0].opts).toMatchObject({
      name: "proj-100000",
      exact: true,
      kind: "claude",
      resume: env.sid,
    });
    expect(env.starts[0].opts.run.args).toEqual(["claude", "--model", "sonnet", "--resume", env.sid]);
    expect(isSwapping("proj-100000")).toBe(false);
    expect(isSwitching("proj-100000")).toBe(false);
    expect(switchView("proj-100000")).toBeUndefined();
    expect(switchRevision("proj-100000")).toBe(1);
    expect(env.getChanges()).toBeGreaterThanOrEqual(2);

    const th = readThreads(env.threadsPath)["proj-100000"];
    expect(th.title).toBe("Fix login flow");
    expect(th.segments).toEqual([]);
    expect(th.notices).toHaveLength(1);
    expect(th.notices![0].text).toBe("Switched to Claude · Sonnet");
  });

  test("same-harness Claude -> GLM resumes same sessionId with ANTHROPIC_MODEL and no handoff", async () => {
    const env = setupEnv();
    await startSwitch("proj-100000", { kind: "claude-glm", model: "GLM-5.3-Flash" }, env.deps);
    expect(env.typed).toEqual([]);
    expect(env.starts[0].opts.kind).toBe("claude-glm");
    expect(env.starts[0].opts.resume).toBe(env.sid);
    expect(env.starts[0].opts.run.script).toContain("ANTHROPIC_MODEL='GLM-5.3-Flash'");
    expect(env.starts[0].opts.run.args).toContain("--resume");
    expect(env.starts[0].opts.run.args).toContain(env.sid);
    expect(readThreads(env.threadsPath)["proj-100000"].notices?.[0].text).toBe("Switched to GLM 5.3-Flash");
  });

  test("same-harness Antigravity Neon -> Hydrogen switches in place via agy --model --resume", async () => {
    const env = setupEnv({ agy: true });
    await startSwitch("proj-100000", { kind: "antigravity", model: "gemini-4-hydrogen" }, env.deps);
    expect(env.typed).toEqual([]);
    expect(env.starts[0].opts.kind).toBe("antigravity");
    expect(env.starts[0].opts.resume).toBe(env.sid);
    expect(env.starts[0].opts.run.args).toEqual(["agy", "--model", "gemini-4-hydrogen", "--resume", env.sid]);
    expect(readThreads(env.threadsPath)["proj-100000"].notices?.[0].text).toBe("Switched to AGY · Hydrogen");
  });

  test("same-harness without sessionId falls back to direct start without --resume", async () => {
    const env = setupEnv({ sessionId: "" });
    const res = await startSwitch("proj-100000", { kind: "claude", model: "sonnet" }, env.deps);
    expect((res as any).mode).toBe("direct");
    expect(env.starts[0].opts.resume).toBeUndefined();
    expect(env.starts[0].opts.run.args).toEqual(["claude", "--model", "sonnet"]);
    const rec = readThreads(env.threadsPath)["proj-100000"];
    expect(rec?.segments).toEqual([]);
    expect(rec?.notices).toBeUndefined();
    expect(rec?.model?.id).toBe("sonnet");
  });

  test("cross-harness Claude -> Antigravity writes handoff, saves ThreadSegment, and starts agy with --prompt-interactive", async () => {
    const env = setupEnv();
    const res = await startSwitch("proj-100000", { kind: "antigravity", model: "gemini-4-neon" }, env.deps);
    expect(res).toEqual({
      state: "writing",
      targetKind: "antigravity",
      targetModel: "gemini-4-neon",
      targetLabel: "AGY · Neon",
      mode: "handoff",
    });
    expect(isSwitching("proj-100000")).toBe(true);
    expect(isSwapping("proj-100000")).toBe(false);
    expect(env.typed).toHaveLength(1);
    expect(env.typed[0].enter).toBe(true);
    expect(env.typed[0].text).toContain("Write a handoff so a fresh session can continue this work");

    const notesDir = join(env.proj, "notes", "2026-12-11");
    mkdirSync(notesDir, { recursive: true });
    const handoffFile = join(notesDir, "HANDOFF-login.md");
    writeFileSync(handoffFile, "# Handoff\n");

    // A reply from before asked does not trigger swap; once asked + reply arrives, swap runs.
    appendFileSync(
      env.transcript!,
      [
        JSON.stringify({ type: "assistant", uuid: "pre", message: { model: "claude-opus-5-5", content: [{ type: "text", text: "notes/2026-12-11/HANDOFF-login.md" }] } }),
        JSON.stringify({ type: "user", uuid: "u2", message: { content: env.typed[0].text } }),
        JSON.stringify({ type: "assistant", uuid: "a2", message: { model: "claude-opus-5-5", content: [{ type: "text", text: "notes/2026-12-11/HANDOFF-login.md" }] } }),
      ].join("\n") + "\n",
    );

    await until(() => switchRevision("proj-100000") === 1, "cross-harness swap completion");
    expect(isSwitching("proj-100000")).toBe(false);
    expect(env.kills).toEqual([{ name: "proj-100000", opts: { preserveThread: true } }]);
    expect(env.starts).toHaveLength(1);
    expect(env.starts[0].opts.kind).toBe("antigravity");
    expect(env.starts[0].opts.resume).toBeUndefined();
    expect(env.starts[0].opts.run.args).toEqual([
      "agy",
      "--model",
      "gemini-4-neon",
      "--prompt-interactive=Read notes/2026-12-11/HANDOFF-login.md and do it",
    ]);

    const rec = readThreads(env.threadsPath)["proj-100000"];
    expect(rec.title).toBe("Fix login flow");
    expect(rec.segments).toHaveLength(1);
    expect(rec.segments[0]).toMatchObject({
      kind: "claude",
      harness: "claude",
      model: "claude-opus-5-5",
      label: "Claude · Opus",
      sessionId: env.sid,
      logFile: env.transcript,
      switchedTo: "AGY · Neon",
      handoffFile: "notes/2026-12-11/HANDOFF-login.md",
    });
  });

  test("cross-harness Antigravity -> Claude watches agy transcript and passes -- <prompt> to claude", async () => {
    const env = setupEnv({ agy: true });
    const res = await startSwitch("proj-100000", { kind: "claude", model: "sonnet" }, env.deps);
    expect((res as any).state).toBe("writing");

    const notesDir = join(env.proj, "notes", "2026-12-11");
    mkdirSync(notesDir, { recursive: true });
    writeFileSync(join(notesDir, "HANDOFF-agy.md"), "# From agy\n");
    appendFileSync(
      env.transcript!,
      [
        JSON.stringify({ step_index: 2, type: "USER_INPUT", content: `<USER_REQUEST>\n${env.typed[0].text}\n</USER_REQUEST>` }),
        JSON.stringify({ step_index: 3, type: "PLANNER_RESPONSE", model: "gemini-4-neon-high", content: "notes/2026-12-11/HANDOFF-agy.md" }),
      ].join("\n") + "\n",
    );

    await until(() => switchRevision("proj-100000") === 1, "agy -> claude swap completion");
    expect(env.starts[0].opts.kind).toBe("claude");
    expect(env.starts[0].opts.run.args).toEqual(["claude", "--model", "sonnet", "--", "Read notes/2026-12-11/HANDOFF-agy.md and do it"]);
    const rec = readThreads(env.threadsPath)["proj-100000"];
    expect(rec.segments[0]).toMatchObject({
      kind: "antigravity",
      harness: "antigravity",
      logFile: env.transcript,
      switchedTo: "Claude · Sonnet",
      handoffFile: "notes/2026-12-11/HANDOFF-agy.md",
    });
  });

  test("empty chat cross-harness skips handoff and switches directly without recording segment", async () => {
    const env = setupEnv({ empty: true });
    const res = await startSwitch("proj-100000", { kind: "antigravity", model: "gemini-4-neon" }, env.deps);
    expect(res).toEqual({
      state: "swapping",
      targetKind: "antigravity",
      targetModel: "gemini-4-neon",
      targetLabel: "AGY · Neon",
      mode: "direct",
    });
    expect(env.typed).toEqual([]);
    expect(env.starts[0].opts.run.args).toEqual(["agy", "--model", "gemini-4-neon"]);
    const rec = readThreads(env.threadsPath)["proj-100000"];
    expect(rec?.segments).toEqual([]);
    expect(rec?.notices).toBeUndefined();
    expect(rec?.model?.id).toBe("gemini-4-neon");
  });

  test("validates 400 on worker/non-chat/bad target, 409 on working/waiting/overlapping, and returns unchanged", async () => {
    const env = setupEnv();
    expect(await startSwitch("proj-100000", { kind: "claude", model: "opus" }, env.deps)).toEqual({ status: "unchanged" });

    env.setSession(baseSession({ dir: env.proj, state: "working" }));
    await expect(startSwitch("proj-100000", { kind: "claude", model: "sonnet" }, env.deps)).rejects.toMatchObject({ status: 409 });

    env.setSession(baseSession({ dir: env.proj, state: "waiting", prompt: { kind: "other", answerable: false, at: 1000 } }));
    await expect(startSwitch("proj-100000", { kind: "claude", model: "sonnet" }, env.deps)).rejects.toMatchObject({ status: 409 });

    env.setSession(baseSession({ dir: env.proj, worker: true }));
    await expect(startSwitch("proj-100000", { kind: "claude", model: "sonnet" }, env.deps)).rejects.toMatchObject({ status: 400 });

    env.setSession(baseSession({ dir: env.proj, kind: "shell", harness: "shell", chat: undefined }));
    await expect(startSwitch("proj-100000", { kind: "claude", model: "sonnet" }, env.deps)).rejects.toMatchObject({ status: 400 });

    env.setSession(undefined);
    await expect(startSwitch("proj-100000", { kind: "claude", model: "sonnet" }, env.deps)).rejects.toMatchObject({ status: 404 });

    // Overlapping switch during writing
    const env2 = setupEnv();
    await startSwitch("proj-100000", { kind: "antigravity", model: "gemini-4-neon" }, env2.deps);
    await expect(startSwitch("proj-100000", { kind: "claude", model: "sonnet" }, env2.deps)).rejects.toMatchObject({ status: 409 });
  });

  test("cancelSwitch interrupts during writing, clears state, and rejects 409 while swapping", async () => {
    const env = setupEnv();
    await startSwitch("proj-100000", { kind: "antigravity", model: "gemini-4-neon" }, env.deps);
    await cancelSwitch("proj-100000", env.deps);
    expect(env.interrupts).toEqual(["proj-100000"]);
    expect(isSwitching("proj-100000")).toBe(false);
    expect(switchView("proj-100000")).toBeUndefined();
    expect(env.kills).toEqual([]);
    await expect(cancelSwitch("proj-100000", env.deps)).rejects.toMatchObject({ status: 404 });

    // Reject 409 while swapping
    const env2 = setupEnv();
    let seen409 = false;
    env2.deps.startSession = async (d, o) => {
      try {
        await cancelSwitch(o.name, env2.deps);
      } catch (e) {
        seen409 = e instanceof HttpError && e.status === 409;
      }
      return o.name;
    };
    await startSwitch("proj-100000", { kind: "claude", model: "sonnet" }, env2.deps);
    expect(seen409).toBe(true);
  });

  test("handoff failure (limit stop or timeout) sets failed state without killing session, and skipHandoff retries directly", async () => {
    const env = setupEnv();
    await startSwitch("proj-100000", { kind: "antigravity", model: "gemini-4-neon" }, env.deps);
    env.setSession(baseSession({ dir: env.proj, transcript: env.transcript, limit: {} }));
    await until(() => switchView("proj-100000")?.state === "failed", "failed on limit");
    expect(env.kills).toEqual([]);
    expect(isSwitching("proj-100000")).toBe(false);
    expect(switchView("proj-100000")?.error).toContain("limit");

    // Now retry with skipHandoff: true
    env.setSession(baseSession({ dir: env.proj, transcript: env.transcript }));
    const res = await startSwitch("proj-100000", { kind: "antigravity", model: "gemini-4-neon", skipHandoff: true }, env.deps);
    expect((res as any).mode).toBe("direct");
    expect(env.kills).toHaveLength(1);
    expect(env.starts[0].opts.run.args).toEqual(["agy", "--model", "gemini-4-neon"]);
    const rec = readThreads(env.threadsPath)["proj-100000"];
    expect(rec.segments).toHaveLength(1);
    expect(rec.segments[0].handoffFile).toBeUndefined();
  });

  test("launch failure after killSession attempts automatic resume recovery of previous session", async () => {
    const env = setupEnv();
    let calls = 0;
    env.deps.startSession = async (d, o) => {
      calls++;
      if (calls === 1) throw new Error("agy crashed on startup");
      env.starts.push({ dir: d, opts: o });
      return o.name;
    };

    const res = await startSwitch("proj-100000", { kind: "claude", model: "sonnet" }, env.deps);
    expect(calls).toBe(2);
    expect(env.starts).toHaveLength(1);
    expect(env.starts[0].opts).toMatchObject({
      name: "proj-100000",
      exact: true,
      kind: "claude",
      resume: env.sid,
    });
    expect(isSwapping("proj-100000")).toBe(false);
    expect((res as any).state).toBe("failed");
    expect(switchView("proj-100000")).toMatchObject({
      state: "failed",
      error: "Couldn't start Claude · Sonnet — restored previous session",
    });
    // Cancel clears the failed banner
    await cancelSwitch("proj-100000", env.deps);
    expect(switchView("proj-100000")).toBeUndefined();
  });

  test("handoff timeout and reply without handoff file fail cleanly without killing session", async () => {
    // Timeout failure
    const env1 = setupEnv();
    let t = 1000;
    env1.deps.now = () => t;
    env1.deps.handoffTimeoutMs = 200;
    await startSwitch("proj-100000", { kind: "antigravity", model: "gemini-4-neon" }, env1.deps);
    t = 1300;
    await until(() => switchView("proj-100000")?.state === "failed", "timeout failure");
    expect(switchView("proj-100000")?.error).toBe("No handoff file came back");
    expect(env1.kills).toEqual([]);

    // Reply without handoff file when turn finishes
    const env2 = setupEnv();
    await startSwitch("proj-100000", { kind: "antigravity", model: "gemini-4-neon" }, env2.deps);
    appendFileSync(
      env2.transcript!,
      [
        JSON.stringify({ type: "user", uuid: "u2", message: { content: env2.typed[0].text } }),
        JSON.stringify({ type: "assistant", uuid: "a2", message: { model: "claude-opus-5-5", content: [{ type: "text", text: "I could not write a file." }] } }),
      ].join("\n") + "\n",
    );
    await until(() => switchView("proj-100000")?.state === "failed", "done without file failure");
    expect(switchView("proj-100000")?.error).toBe("No handoff file came back");
    expect(env2.kills).toEqual([]);
  });

  test("launch failure where recovery also fails reports saved handoff file path", async () => {
    const env = setupEnv();
    env.deps.startSession = async () => {
      throw new Error("zmx down");
    };
    await startSwitch("proj-100000", { kind: "antigravity", model: "gemini-4-neon" }, env.deps);
    const notesDir = join(env.proj, "notes", "2026-12-11");
    mkdirSync(notesDir, { recursive: true });
    writeFileSync(join(notesDir, "HANDOFF-saved.md"), "# saved\n");
    appendFileSync(
      env.transcript!,
      [
        JSON.stringify({ type: "user", uuid: "u2", message: { content: env.typed[0].text } }),
        JSON.stringify({ type: "assistant", uuid: "a2", message: { model: "claude-opus-5-5", content: [{ type: "text", text: "notes/2026-12-11/HANDOFF-saved.md" }] } }),
      ].join("\n") + "\n",
    );
    await until(() => switchView("proj-100000")?.state === "failed", "double failure with saved handoff path");
    expect(switchView("proj-100000")?.error).toContain("notes/2026-12-11/HANDOFF-saved.md");
  });

  test("effort-only switch on Claude and Antigravity passes normalized model + --effort + --resume, records notice, detects unchanged, and rejects invalid/GLM", async () => {
    // Claude effort-only switch (kind omitted)
    const envC = setupEnv();
    let clock = 5000;
    envC.deps.now = () => clock;
    const resC = await startSwitch("proj-100000", { effort: "high" }, envC.deps);
    expect(resC).toEqual({
      state: "swapping",
      targetKind: "claude",
      targetModel: "claude-opus-5-5",
      targetEffort: "high",
      targetLabel: "High effort",
      mode: "in-place",
    });
    expect(envC.starts[0].opts.run.args).toEqual(["claude", "--model", "claude-opus-5-5", "--effort", "high", "--resume", envC.sid]);
    expect(threadEffort("proj-100000", envC.threadsPath)).toEqual({ level: "high", at: 5000 });
    expect(readThreads(envC.threadsPath)["proj-100000"].notices?.map((n) => n.text)).toEqual(["Effort set to High"]);

    // Unchanged when requesting same effort again (with or without kind/model)
    expect(await startSwitch("proj-100000", { effort: "high" }, envC.deps)).toEqual({ status: "unchanged" });
    expect(await startSwitch("proj-100000", { kind: "claude", model: "opus", effort: "high" }, envC.deps)).toEqual({ status: "unchanged" });

    // Switching to xhigh records "Effort set to Extra high"
    clock = 6000;
    await startSwitch("proj-100000", { effort: "xhigh" }, envC.deps);
    expect(threadEffort("proj-100000", envC.threadsPath)).toEqual({ level: "xhigh", at: 6000 });
    expect(readThreads(envC.threadsPath)["proj-100000"].notices?.map((n) => n.text)).toEqual(["Effort set to High", "Effort set to Extra high"]);

    // Antigravity effort-only switch normalizes gemini-4-carbon-low -> gemini-4-carbon and passes both --model and --effort with --resume
    const envA = setupEnv({ agy: true, model: "gemini-4-carbon-low" });
    envA.deps.now = () => 7000;
    const resA = await startSwitch("proj-100000", { effort: "high" }, envA.deps);
    expect(resA).toMatchObject({
      state: "swapping",
      targetKind: "antigravity",
      targetModel: "gemini-4-carbon",
      targetEffort: "high",
      mode: "in-place",
    });
    expect(envA.starts[0].opts.run.args).toEqual(["agy", "--model", "gemini-4-carbon", "--effort", "high", "--resume", envA.sid]);
    expect(threadEffort("proj-100000", envA.threadsPath)).toEqual({ level: "high", at: 7000 });
    expect(readThreads(envA.threadsPath)["proj-100000"].notices?.map((n) => n.text)).toEqual(["Effort set to High"]);

    // Effort-only on empty chat with sessionId still runs in-place; without sessionId runs direct
    const envEmptyWithSid = setupEnv({ agy: true, empty: true, model: "gemini-4-carbon-low" });
    const resEmptySid = await startSwitch("proj-100000", { effort: "medium" }, envEmptyWithSid.deps);
    expect((resEmptySid as any).mode).toBe("in-place");
    expect(envEmptyWithSid.starts[0].opts.run.args).toEqual(["agy", "--model", "gemini-4-carbon", "--effort", "medium", "--resume", envEmptyWithSid.sid]);

    const envNoSid = setupEnv({ sessionId: "" });
    const resNoSid = await startSwitch("proj-100000", { effort: "low" }, envNoSid.deps);
    expect((resNoSid as any).mode).toBe("direct");
    expect(envNoSid.starts[0].opts.run.args).toEqual(["claude", "--model", "claude-opus-5-5", "--effort", "low"]);
    expect(threadEffort("proj-100000", envNoSid.threadsPath)?.level).toBe("low");

    // currentEffort unchanged detection when no saved threadEffort exists yet
    const envCur = setupEnv();
    expect(await startSwitch("proj-100000", { kind: "claude", model: "opus", effort: "medium", currentEffort: "medium" }, envCur.deps)).toEqual({
      status: "unchanged",
    });

    // Rejects invalid effort & effort on GLM
    await expect(startSwitch("proj-100000", { effort: "extreme" }, envC.deps)).rejects.toMatchObject({ status: 400, message: "invalid effort level" });
    await expect(startSwitch("proj-100000", { effort: "HIGH" }, envC.deps)).rejects.toMatchObject({ status: 400, message: "invalid effort level" });
    await expect(startSwitch("proj-100000", { kind: "claude-glm", model: "GLM-5.3", effort: "high" }, envC.deps)).rejects.toMatchObject({
      status: 400,
      message: "GLM 5.3 doesn't support effort",
    });

    const envG = setupEnv({ kind: "claude-glm", harness: "glm", model: "GLM-5.3" });
    await expect(startSwitch("proj-100000", { effort: "high" }, envG.deps)).rejects.toMatchObject({ status: 400 });
  });

  test("carries effort across same-harness and cross-harness handoff switches, and clears stale effort when switching into GLM", async () => {
    // Same-harness model switch carries threadEffort and updates timestamp
    const env1 = setupEnv();
    setThreadEffort("proj-100000", { level: "xhigh", at: 1000 }, "Fix login flow", env1.threadsPath);
    env1.deps.now = () => 2000;
    const r1 = await startSwitch("proj-100000", { kind: "claude", model: "sonnet" }, env1.deps);
    expect(r1).toMatchObject({ targetKind: "claude", targetModel: "sonnet", targetEffort: "xhigh", mode: "in-place" });
    expect(env1.starts[0].opts.run.args).toEqual(["claude", "--model", "sonnet", "--effort", "xhigh", "--resume", env1.sid]);
    expect(threadEffort("proj-100000", env1.threadsPath)).toEqual({ level: "xhigh", at: 2000 });
    expect(readThreads(env1.threadsPath)["proj-100000"].notices?.map((n) => n.text)).toEqual(["Switched to Claude · Sonnet"]);

    // Switching into GLM omits --effort and clears saved threadEffort
    env1.setSession(baseSession({ dir: env1.proj, model: "claude-sonnet-5-5", transcript: env1.transcript }));
    env1.deps.now = () => 3000;
    await startSwitch("proj-100000", { kind: "claude-glm", model: "GLM-5.3" }, env1.deps);
    expect(env1.starts[1].opts.run.args).not.toContain("--effort");
    expect(threadEffort("proj-100000", env1.threadsPath)).toBeUndefined();
    expect(readThreads(env1.threadsPath)["proj-100000"].notices).toHaveLength(2);

    // Cross-harness Claude -> Antigravity handoff carries currentEffort through pre-flight and final launchFor
    const env2 = setupEnv();
    const launchCalls: { kind: string; opts: any }[] = [];
    const origLaunch = env2.deps.launchFor!;
    env2.deps.launchFor = async (k, r, h, f, b, lo) => {
      launchCalls.push({ kind: k, opts: lo });
      return origLaunch(k, r, h, f, b, lo);
    };
    env2.deps.now = () => 4000;
    const revBefore = switchRevision("proj-100000");
    const r2 = await startSwitch("proj-100000", { kind: "antigravity", model: "gemini-4-neon", currentEffort: "medium" }, env2.deps);
    expect(r2).toMatchObject({ state: "writing", targetKind: "antigravity", targetModel: "gemini-4-neon", targetEffort: "medium", mode: "handoff" });
    expect(launchCalls[0]).toEqual({ kind: "antigravity", opts: { model: "gemini-4-neon", effort: "medium" } });

    const notesDir = join(env2.proj, "notes", "2026-12-11");
    mkdirSync(notesDir, { recursive: true });
    writeFileSync(join(notesDir, "HANDOFF-eff.md"), "# Handoff\n");
    appendFileSync(
      env2.transcript!,
      [
        JSON.stringify({ type: "user", uuid: "u2", message: { content: env2.typed[0].text } }),
        JSON.stringify({ type: "assistant", uuid: "a2", message: { model: "claude-opus-5-5", content: [{ type: "text", text: "notes/2026-12-11/HANDOFF-eff.md" }] } }),
      ].join("\n") + "\n",
    );
    await until(() => switchRevision("proj-100000") === revBefore + 1, "handoff with carried effort");
    expect(launchCalls[1]).toEqual({ kind: "antigravity", opts: { model: "gemini-4-neon", effort: "medium" } });
    expect(env2.starts[0].opts.run.args).toEqual([
      "agy",
      "--model",
      "gemini-4-neon",
      "--effort",
      "medium",
      "--prompt-interactive=Read notes/2026-12-11/HANDOFF-eff.md and do it",
    ]);
    expect(threadEffort("proj-100000", env2.threadsPath)).toEqual({ level: "medium", at: 4000 });

    // Cross-harness Antigravity -> Claude handoff carries saved threadEffort
    const env3 = setupEnv({ agy: true });
    setThreadEffort("proj-100000", { level: "max", at: 4500 }, "Fix login flow", env3.threadsPath);
    env3.deps.now = () => 5000;
    const revBefore3 = switchRevision("proj-100000");
    await startSwitch("proj-100000", { kind: "claude", model: "opus" }, env3.deps);
    const notesDir3 = join(env3.proj, "notes", "2026-12-11");
    mkdirSync(notesDir3, { recursive: true });
    writeFileSync(join(notesDir3, "HANDOFF-eff2.md"), "# From agy\n");
    appendFileSync(
      env3.transcript!,
      [
        JSON.stringify({ step_index: 2, type: "USER_INPUT", content: `<USER_REQUEST>\n${env3.typed[0].text}\n</USER_REQUEST>` }),
        JSON.stringify({ step_index: 3, type: "PLANNER_RESPONSE", model: "gemini-4-neon-high", content: "notes/2026-12-11/HANDOFF-eff2.md" }),
      ].join("\n") + "\n",
    );
    await until(() => switchRevision("proj-100000") === revBefore3 + 1, "agy -> claude handoff with carried effort");
    expect(env3.starts[0].opts.run.args).toEqual([
      "claude",
      "--model",
      "opus",
      "--effort",
      "max",
      "--",
      "Read notes/2026-12-11/HANDOFF-eff2.md and do it",
    ]);
    expect(threadEffort("proj-100000", env3.threadsPath)).toEqual({ level: "max", at: 5000 });
  });

  test("Codex <-> Codex in-place switching, ultra effort, clamping to max, 400 rejections, and cross-harness handoffs", async () => {
    // 1. Codex effort-only ultra on gpt-6.2-astra + in-place model switch to gpt-6-luna (clamps ultra -> max)
    const env = setupEnv({ codex: true, model: "gpt-6.2-astra", effort: "high" });
    env.deps.now = () => 1000;
    const effRes = await startSwitch("proj-100000", { effort: "ultra" }, env.deps);
    expect(effRes).toEqual({
      state: "swapping",
      targetKind: "codex",
      targetModel: "gpt-6.2-astra",
      targetEffort: "ultra",
      targetLabel: "Ultra effort",
      mode: "in-place",
    });
    expect(env.starts[0].opts.run.args).toEqual([
      "codex",
      "resume",
      "-m",
      "gpt-6.2-astra",
      "-c",
      'model_reasoning_effort="ultra"',
      env.sid,
    ]);
    expect(threadEffort("proj-100000", env.threadsPath)).toEqual({ level: "ultra", at: 1000 });

    // Switching from gpt-6.2-astra (ultra) -> gpt-6-luna (no explicit effort) clamps ultra -> max
    env.deps.now = () => 2000;
    const modRes = await startSwitch("proj-100000", { kind: "codex", model: "gpt-6-luna" }, env.deps);
    expect(modRes).toMatchObject({
      state: "swapping",
      targetKind: "codex",
      targetModel: "gpt-6-luna",
      targetEffort: "max",
      targetLabel: "Codex · GPT-6-Luna",
      mode: "in-place",
    });
    expect(env.starts[1].opts.run.args).toEqual([
      "codex",
      "resume",
      "-m",
      "gpt-6-luna",
      "-c",
      'model_reasoning_effort="max"',
      env.sid,
    ]);
    expect(threadEffort("proj-100000", env.threadsPath)).toEqual({ level: "max", at: 2000 });

    // Explicit ultra is rejected with 400 on gpt-6-luna, Claude, and Antigravity
    env.setSession(baseSession({ dir: env.proj, kind: "codex", harness: "codex", model: "gpt-6-luna", sessionId: env.sid }));
    await expect(startSwitch("proj-100000", { effort: "ultra" }, env.deps)).rejects.toMatchObject({ status: 400 });
    await expect(startSwitch("proj-100000", { kind: "codex", model: "gpt-6-luna", effort: "ultra" }, env.deps)).rejects.toMatchObject({ status: 400 });
    await expect(startSwitch("proj-100000", { kind: "claude", model: "opus", effort: "ultra" }, env.deps)).rejects.toMatchObject({ status: 400 });
    await expect(startSwitch("proj-100000", { kind: "antigravity", model: "gemini-4-neon", effort: "ultra" }, env.deps)).rejects.toMatchObject({ status: 400 });

    const envC = setupEnv({ withCodex: true });
    await expect(startSwitch("proj-100000", { effort: "ultra" }, envC.deps)).rejects.toMatchObject({ status: 400 });
    const envA = setupEnv({ agy: true, withCodex: true });
    await expect(startSwitch("proj-100000", { effort: "ultra" }, envA.deps)).rejects.toMatchObject({ status: 400 });

    // 2. Codex -> Claude handoff watches Codex rollout via codexReplyEvent, clamps ultra -> max, and records harness: "codex"
    const envCxCl = setupEnv({ codex: true, model: "gpt-6.2-astra", effort: "ultra" });
    envCxCl.deps.now = () => 3000;
    const rev1 = switchRevision("proj-100000");
    const handRes = await startSwitch("proj-100000", { kind: "claude", model: "opus" }, envCxCl.deps);
    expect(handRes).toMatchObject({ state: "writing", targetKind: "claude", targetModel: "opus", targetEffort: "max", mode: "handoff" });

    const notes1 = join(envCxCl.proj, "notes", "2026-12-11");
    mkdirSync(notes1, { recursive: true });
    writeFileSync(join(notes1, "HANDOFF-cx.md"), "# From codex\n");
    appendFileSync(
      envCxCl.transcript!,
      [
        JSON.stringify({
          type: "event_msg",
          payload: { type: "item_completed", item: { type: "UserMessage", content: [{ type: "input_text", text: envCxCl.typed[0].text }] } },
        }),
        JSON.stringify({
          type: "response_item",
          payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: "notes/2026-12-11/HANDOFF-cx.md" }] },
        }),
      ].join("\n") + "\n",
    );
    await until(() => switchRevision("proj-100000") === rev1 + 1, "codex -> claude handoff completion");
    expect(envCxCl.starts[0].opts.run.args).toEqual([
      "claude",
      "--model",
      "opus",
      "--effort",
      "max",
      "--",
      "Read notes/2026-12-11/HANDOFF-cx.md and do it",
    ]);
    expect(readThreads(envCxCl.threadsPath)["proj-100000"].segments[0]).toMatchObject({
      kind: "codex",
      harness: "codex",
      model: "gpt-6.2-astra",
      logFile: envCxCl.transcript,
      switchedTo: "Claude · Opus",
      handoffFile: "notes/2026-12-11/HANDOFF-cx.md",
    });

    // 3. Claude -> Codex handoff passes "--" before positional prompt so flag/subcommand prompts can't inject options
    const envClCx = setupEnv({ withCodex: true });
    setThreadEffort("proj-100000", { level: "high", at: 1000 }, "Fix login flow", envClCx.threadsPath);
    const rev2 = switchRevision("proj-100000");
    await startSwitch("proj-100000", { kind: "codex", model: "gpt-6.2-astra", effort: "ultra" }, envClCx.deps);
    const notes2 = join(envClCx.proj, "notes", "2026-12-11");
    mkdirSync(notes2, { recursive: true });
    writeFileSync(join(notes2, "HANDOFF-to-cx.md"), "# To codex\n");
    appendFileSync(
      envClCx.transcript!,
      [
        JSON.stringify({ type: "user", uuid: "u2", message: { content: envClCx.typed[0].text } }),
        JSON.stringify({ type: "assistant", uuid: "a2", message: { model: "claude-opus-5-5", content: [{ type: "text", text: "notes/2026-12-11/HANDOFF-to-cx.md" }] } }),
      ].join("\n") + "\n",
    );
    await until(() => switchRevision("proj-100000") === rev2 + 1, "claude -> codex handoff completion");
    expect(envClCx.starts[0].opts.kind).toBe("codex");
    expect(envClCx.starts[0].opts.run.args).toEqual([
      "codex",
      "-m",
      "gpt-6.2-astra",
      "-c",
      'model_reasoning_effort="ultra"',
      "--",
      "Read notes/2026-12-11/HANDOFF-to-cx.md and do it",
    ]);

    // 4. Codex launch failure recovers previous Codex session with model, prevEffort, and overrideModelOnResume
    const envFail = setupEnv({ codex: true, model: "gpt-6.2-astra", effort: "ultra" });
    let startCount = 0;
    const origStart = envFail.deps.startSession!;
    envFail.deps.startSession = async (d, o) => {
      startCount++;
      if (startCount === 1) throw new Error("codex failed");
      return origStart(d, o);
    };
    const failRes = await startSwitch("proj-100000", { kind: "codex", model: "gpt-6-luna" }, envFail.deps);
    expect(failRes).toMatchObject({ state: "failed", error: "Couldn't start Codex · GPT-6-Luna — restored previous session" });
    expect(envFail.starts).toHaveLength(1);
    expect(envFail.starts[0].opts).toMatchObject({ kind: "codex", resume: envFail.sid });
    expect(envFail.starts[0].opts.run.args).toEqual([
      "codex",
      "resume",
      "-m",
      "gpt-6.2-astra",
      "-c",
      'model_reasoning_effort="ultra"',
      envFail.sid,
    ]);
  });

  test("Codex persistent effort works on gpt-6.3-astra, clamps to ultra/max on downgrade, and rejects 400 where unsupported", async () => {
    // 1. Effort-only persistent on gpt-6.3-astra succeeds and saves threadEffort
    const env = setupEnv({ codex: true, model: "gpt-6.3-astra", effort: "ultra" });
    env.deps.now = () => 1000;
    const effRes = await startSwitch("proj-100000", { effort: "persistent" }, env.deps);
    expect(effRes).toEqual({
      state: "swapping",
      targetKind: "codex",
      targetModel: "gpt-6.3-astra",
      targetEffort: "persistent",
      targetLabel: "Persistent effort",
      mode: "in-place",
    });
    expect(env.starts[0].opts.run.args).toEqual([
      "codex",
      "resume",
      "-m",
      "gpt-6.3-astra",
      "-c",
      'model_reasoning_effort="persistent"',
      env.sid,
    ]);
    expect(threadEffort("proj-100000", env.threadsPath)).toEqual({ level: "persistent", at: 1000 });

    // 2. Switching gpt-6.3-astra (persistent) -> gpt-6.2-astra (no explicit effort) clamps persistent -> ultra
    env.deps.now = () => 2000;
    const to62 = await startSwitch("proj-100000", { kind: "codex", model: "gpt-6.2-astra" }, env.deps);
    expect(to62).toMatchObject({
      state: "swapping",
      targetKind: "codex",
      targetModel: "gpt-6.2-astra",
      targetEffort: "ultra",
      targetLabel: "Codex · GPT-6.2-Astra",
      mode: "in-place",
    });
    expect(env.starts[1].opts.run.args).toEqual([
      "codex",
      "resume",
      "-m",
      "gpt-6.2-astra",
      "-c",
      'model_reasoning_effort="ultra"',
      env.sid,
    ]);
    expect(threadEffort("proj-100000", env.threadsPath)).toEqual({ level: "ultra", at: 2000 });

    // 3. Switching gpt-6.3-astra (persistent) -> gpt-6-luna clamps persistent -> max
    const envLuna = setupEnv({ codex: true, model: "gpt-6.3-astra", effort: "persistent" });
    envLuna.deps.now = () => 3000;
    const toLuna = await startSwitch("proj-100000", { kind: "codex", model: "gpt-6-luna" }, envLuna.deps);
    expect(toLuna).toMatchObject({
      state: "swapping",
      targetKind: "codex",
      targetModel: "gpt-6-luna",
      targetEffort: "max",
      mode: "in-place",
    });
    expect(envLuna.starts[0].opts.run.args).toEqual([
      "codex",
      "resume",
      "-m",
      "gpt-6-luna",
      "-c",
      'model_reasoning_effort="max"',
      envLuna.sid,
    ]);

    // 4. Switching gpt-6.3-astra (persistent) -> Claude / Antigravity handoff clamps persistent -> max
    const envCl = setupEnv({ codex: true, model: "gpt-6.3-astra", effort: "persistent" });
    envCl.deps.now = () => 4000;
    const revCl = switchRevision("proj-100000");
    const clHand = await startSwitch("proj-100000", { kind: "claude", model: "opus" }, envCl.deps);
    expect(clHand).toMatchObject({ state: "writing", targetKind: "claude", targetModel: "opus", targetEffort: "max", mode: "handoff" });
    const notesCl = join(envCl.proj, "notes", "2026-12-11");
    mkdirSync(notesCl, { recursive: true });
    writeFileSync(join(notesCl, "HANDOFF-p1.md"), "# From 6.3\n");
    appendFileSync(
      envCl.transcript!,
      [
        JSON.stringify({
          type: "event_msg",
          payload: { type: "item_completed", item: { type: "UserMessage", content: [{ type: "input_text", text: envCl.typed[0].text }] } },
        }),
        JSON.stringify({
          type: "response_item",
          payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: "notes/2026-12-11/HANDOFF-p1.md" }] },
        }),
      ].join("\n") + "\n",
    );
    await until(() => switchRevision("proj-100000") === revCl + 1, "codex persistent -> claude handoff");
    expect(envCl.starts[0].opts.run.args).toEqual([
      "claude",
      "--model",
      "opus",
      "--effort",
      "max",
      "--",
      "Read notes/2026-12-11/HANDOFF-p1.md and do it",
    ]);

    const envAgy = setupEnv({ codex: true, model: "gpt-6.3-astra", effort: "persistent" });
    envAgy.deps.now = () => 5000;
    const revAgy = switchRevision("proj-100000");
    const agyHand = await startSwitch("proj-100000", { kind: "antigravity", model: "gemini-4-neon" }, envAgy.deps);
    expect(agyHand).toMatchObject({
      state: "writing",
      targetKind: "antigravity",
      targetModel: "gemini-4-neon",
      targetEffort: "max",
      mode: "handoff",
    });
    const notesAgy = join(envAgy.proj, "notes", "2026-12-11");
    mkdirSync(notesAgy, { recursive: true });
    writeFileSync(join(notesAgy, "HANDOFF-p2.md"), "# To agy\n");
    appendFileSync(
      envAgy.transcript!,
      [
        JSON.stringify({
          type: "event_msg",
          payload: { type: "item_completed", item: { type: "UserMessage", content: [{ type: "input_text", text: envAgy.typed[0].text }] } },
        }),
        JSON.stringify({
          type: "response_item",
          payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: "notes/2026-12-11/HANDOFF-p2.md" }] },
        }),
      ].join("\n") + "\n",
    );
    await until(() => switchRevision("proj-100000") === revAgy + 1, "codex persistent -> agy handoff");
    expect(envAgy.starts[0].opts.run.args).toEqual([
      "agy",
      "--model",
      "gemini-4-neon",
      "--effort",
      "max",
      "--prompt-interactive=Read notes/2026-12-11/HANDOFF-p2.md and do it",
    ]);

    // 5. Explicit persistent is rejected with 400 on gpt-6.2-astra, gpt-6-luna, Claude, and Antigravity
    env.setSession(baseSession({ dir: env.proj, kind: "codex", harness: "codex", model: "gpt-6.2-astra", sessionId: env.sid }));
    await expect(startSwitch("proj-100000", { effort: "persistent" }, env.deps)).rejects.toMatchObject({ status: 400 });
    await expect(startSwitch("proj-100000", { kind: "codex", model: "gpt-6.2-astra", effort: "persistent" }, env.deps)).rejects.toMatchObject({ status: 400 });

    env.setSession(baseSession({ dir: env.proj, kind: "codex", harness: "codex", model: "gpt-6-luna", sessionId: env.sid }));
    await expect(startSwitch("proj-100000", { effort: "persistent" }, env.deps)).rejects.toMatchObject({ status: 400 });
    await expect(startSwitch("proj-100000", { kind: "codex", model: "gpt-6-luna", effort: "persistent" }, env.deps)).rejects.toMatchObject({ status: 400 });
    await expect(startSwitch("proj-100000", { kind: "claude", model: "opus", effort: "persistent" }, env.deps)).rejects.toMatchObject({ status: 400 });
    await expect(startSwitch("proj-100000", { kind: "antigravity", model: "gemini-4-neon", effort: "persistent" }, env.deps)).rejects.toMatchObject({ status: 400 });

    const envC = setupEnv({ withCodex: true });
    await expect(startSwitch("proj-100000", { effort: "persistent" }, envC.deps)).rejects.toMatchObject({ status: 400 });
    const envA = setupEnv({ agy: true, withCodex: true });
    await expect(startSwitch("proj-100000", { effort: "persistent" }, envA.deps)).rejects.toMatchObject({ status: 400 });
  });

  test("in-place switch saves threadModel so listSessions supplies it immediately and second switch returns unchanged", async () => {
    // 1. Claude Opus -> Sonnet with real listSessions as deps.find
    const envC = setupEnv();
    const tReply = Date.UTC(2026, 11, 11, 10, 0, 2);
    const tSwitch = tReply + 5_000;
    envC.deps.now = () => tSwitch;

    const cRoot = join(envC.root, "blimp-c");
    mkdirSync(join(cRoot, "status"), { recursive: true });
    mkdirSync(join(envC.claude, "sessions"), { recursive: true });
    appendFileSync(
      envC.transcript!,
      JSON.stringify({
        type: "assistant",
        uuid: "a-usage",
        timestamp: new Date(tReply).toISOString(),
        message: { model: "claude-opus-5-5", usage: { input_tokens: 10 }, content: [{ type: "text", text: "with usage" }] },
      }) + "\n",
    );
    const cMemo = join(cRoot, "session-kinds.json");
    const cConv = join(cRoot, "session-conversations.json");
    writeFileSync(cMemo, JSON.stringify({ "proj-100000": "claude" }));
    writeFileSync(cConv, JSON.stringify({ "proj-100000": envC.sid }));
    writeFileSync(join(envC.claude, "sessions", "501.json"), JSON.stringify({ sessionId: envC.sid, cwd: envC.proj, status: "idle" }));
    const zmxClaude = `  name=proj-100000\tpid=501\tclients=0\tcreated=${Math.floor(tReply / 1000) - 60}\tcwd=${envC.proj}\tcmd=claude`;

    const findClaude = () =>
      listSessions(
        envC.claude,
        zmxClaude,
        join(cRoot, "status"),
        cMemo,
        {},
        { since: 0, seen: {} },
        {},
        true,
        false,
        {},
        {},
        envC.agy,
        cConv,
        join(cRoot, "markers.json"),
        envC.deps.kindsFile!,
        {},
        envC.threadsPath,
      ).find((s) => s.name === "proj-100000");

    envC.deps.find = async () => findClaude();

    const firstC = await startSwitch("proj-100000", { kind: "claude", model: "sonnet" }, envC.deps);
    expect(firstC).toMatchObject({ state: "swapping", targetKind: "claude", targetModel: "sonnet", mode: "in-place" });
    expect(threadModel("proj-100000", envC.threadsPath)).toEqual({ id: "sonnet", at: tSwitch });

    // Before any new reply arrives in transcript, listSessions already reflects Sonnet
    const listedC = findClaude()!;
    expect(listedC.model).toBe("sonnet");
    expect(listedC.pill).toEqual({ harness: "claude", text: "Claude · Sonnet" });
    expect(listedC.label).toBe("Sonnet");

    // Clicking Sonnet a second time returns unchanged without killing/restarting
    expect(await startSwitch("proj-100000", { kind: "claude", model: "sonnet" }, envC.deps)).toEqual({ status: "unchanged" });
    expect(envC.kills).toHaveLength(1);
    expect(envC.starts).toHaveLength(1);

    // 2. Antigravity Hydrogen -> Neon with real listSessions as deps.find
    const envA = setupEnv({ agy: true });
    const aReply = Date.UTC(2026, 11, 11, 10, 0, 2);
    const aSwitch = aReply + 5_000;
    envA.deps.now = () => aSwitch;

    // Antigravity reads transcript.jsonl (not transcript_full.jsonl) for model, plus conversation_summaries.db for updatedAt
    const agyLogs = join(envA.agy, "brain", envA.sid!, ".system_generated", "logs");
    writeFileSync(join(agyLogs, "transcript.jsonl"), JSON.stringify({ type: "PLANNER_RESPONSE", model: "gemini-4-hydrogen-high" }) + "\n");
    const agyDb = new Database(join(envA.agy, "conversation_summaries.db"));
    agyDb.exec(`
      CREATE TABLE conversation_summaries (
        conversation_id TEXT PRIMARY KEY,
        title TEXT NOT NULL DEFAULT '',
        preview TEXT NOT NULL DEFAULT '',
        workspace_uris TEXT NOT NULL DEFAULT '[]',
        status TEXT NOT NULL DEFAULT '',
        last_modified_time TEXT NOT NULL DEFAULT '',
        parent_conversation_id TEXT NOT NULL DEFAULT '',
        nesting_depth INTEGER NOT NULL DEFAULT 0,
        killed INTEGER NOT NULL DEFAULT 0
      );
    `);
    agyDb
      .prepare("INSERT INTO conversation_summaries (conversation_id, title, workspace_uris, status, last_modified_time) VALUES (?, ?, ?, ?, ?)")
      .run(envA.sid!, "Agy flow", JSON.stringify([`file://${envA.proj}`]), "CASCADE_RUN_STATUS_IDLE", "2026-12-11 10:00:02.000+00:00");
    agyDb.close();

    const aRoot = join(envA.root, "blimp-a");
    mkdirSync(join(aRoot, "status"), { recursive: true });
    const aMemo = join(aRoot, "session-kinds.json");
    const aConv = join(aRoot, "session-conversations.json");
    writeFileSync(aMemo, JSON.stringify({ "proj-100000": "antigravity" }));
    writeFileSync(aConv, JSON.stringify({ "proj-100000": envA.sid }));
    const zmxAgy = `  name=proj-100000\tpid=502\tclients=0\tcreated=${Math.floor(aReply / 1000) - 60}\tcwd=${envA.proj}\tcmd=agy`;

    const findAgy = () =>
      listSessions(
        envA.claude,
        zmxAgy,
        join(aRoot, "status"),
        aMemo,
        {},
        { since: 0, seen: {} },
        {},
        true,
        false,
        {},
        {},
        envA.agy,
        aConv,
        join(aRoot, "markers.json"),
        envA.deps.kindsFile!,
        {},
        envA.threadsPath,
      ).find((s) => s.name === "proj-100000");

    envA.deps.find = async () => findAgy();

    const firstA = await startSwitch("proj-100000", { kind: "antigravity", model: "gemini-4-neon" }, envA.deps);
    expect(firstA).toMatchObject({ state: "swapping", targetKind: "antigravity", targetModel: "gemini-4-neon", mode: "in-place" });
    expect(threadModel("proj-100000", envA.threadsPath)).toEqual({ id: "gemini-4-neon", at: aSwitch });

    const listedA = findAgy()!;
    expect(listedA.model).toBe("gemini-4-neon");
    expect(listedA.pill).toEqual({ harness: "antigravity", text: "AGY · Neon" });

    // Second click on Neon returns unchanged immediately
    expect(await startSwitch("proj-100000", { kind: "antigravity", model: "gemini-4-neon" }, envA.deps)).toEqual({ status: "unchanged" });
    expect(envA.kills).toHaveLength(1);
    expect(envA.starts).toHaveLength(1);

    // 3. Switching to a target without a model (custom Claude kind without --model) clears saved threadModel
    writeFileSync(
      envC.deps.kindsFile!,
      JSON.stringify({ kinds: [{ id: "claude-custom", label: "Custom Claude", command: ["claude-custom"], kind: "claude" }] }),
    );
    envC.deps.installed = async () => new Set(["claude", "agy", "claude-custom"]);
    envC.deps.launchFor = async (k, resume) => ({ script: 'exec "$@"', args: ["blimp", k, ...(resume ? ["--resume", resume] : [])] });
    await startSwitch("proj-100000", { kind: "claude-custom" }, envC.deps);
    expect(threadModel("proj-100000", envC.threadsPath)).toBeUndefined();
  });
});
