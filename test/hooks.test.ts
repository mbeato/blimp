import { afterAll, describe, expect, setSystemTime, test } from "bun:test";
import { Database } from "bun:sqlite";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readLoginNote } from "../src/accounts/store";
import { CODEX_HOOKS, installHooks, uninstallHooks, writeHookStatus } from "../src/hooks";
import { saveIntegration, toggleIntegration } from "../src/integrations/store";
import { claudeDir } from "../src/sessions";

const tmp = mkdtempSync(join(tmpdir(), "blimp-hooks-"));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

describe("installHooks", () => {
  test("merges into existing settings, backs up once, and a second run changes nothing", () => {
    const dir = join(tmp, "claude");
    const settings = join(dir, "settings.json");
    const original = {
      model: "opus",
      hooks: {
        Stop: [{ hooks: [{ type: "command", command: "say done" }] }],
        PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: "check" }] }],
      },
    };
    mkdirSync(dir);
    writeFileSync(settings, JSON.stringify(original), { mode: 0o600 });

    expect(installHooks("/opt/it's/blimpd", settings)).toEqual(["Notification", "Stop", "UserPromptSubmit", "PostToolUse", "PermissionRequest", "PreToolUse", "Elicitation", "StopFailure"]);
    const s = JSON.parse(readFileSync(settings, "utf8"));
    const ours = { hooks: [{ type: "command", command: `'/opt/it'\\''s/blimpd' hook`, timeout: 5 }] };
    expect(s.model).toBe("opus");
    expect(s.hooks.PreToolUse).toEqual([original.hooks.PreToolUse[0], { matcher: "AskUserQuestion", ...ours }]);
    expect(s.hooks.Stop).toEqual([original.hooks.Stop[0], ours]);
    expect(s.hooks.Notification).toEqual([ours]);
    expect(statSync(settings).mode & 0o777).toBe(0o600);
    expect(JSON.parse(readFileSync(settings + ".blimp-backup", "utf8"))).toEqual(original);

    const after = readFileSync(settings, "utf8");
    expect(installHooks("/opt/it's/blimpd", settings)).toEqual([]);
    expect(readFileSync(settings, "utf8")).toBe(after);

    // A later change (another event missing) keeps the first backup, not the in-between file.
    const s2 = JSON.parse(after);
    delete s2.hooks.PostToolUse;
    writeFileSync(settings, JSON.stringify(s2));
    expect(installHooks("/usr/bin/blimpd", settings)).toEqual(["PostToolUse"]);
    expect(JSON.parse(readFileSync(settings + ".blimp-backup", "utf8"))).toEqual(original);
    expect(readdirSync(dir).sort()).toEqual(["settings.json", "settings.json.blimp-backup"]); // no temp files left
  });

  test("an older-style unquoted `blimpd hook` counts as installed", () => {
    const settings = join(tmp, "plain.json");
    const hook = { hooks: [{ type: "command", command: "/home/u/.local/bin/blimpd hook" }] };
    writeFileSync(settings, JSON.stringify({ hooks: { Notification: [hook] } }));
    expect(installHooks("/x/blimpd", settings)).toEqual(["Stop", "UserPromptSubmit", "PostToolUse", "PermissionRequest", "PreToolUse", "Elicitation", "StopFailure"]);
  });

  test("idempotent even when the binary isn't called blimpd", () => {
    const settings = join(tmp, "renamed.json");
    expect(installHooks("/x/dist/blimpd-linux-x64", settings)).toHaveLength(8);
    expect(installHooks("/x/dist/blimpd-linux-x64", settings)).toEqual([]);
  });

  test("no settings.json yet: creates it, nothing to back up", () => {
    const settings = join(tmp, "fresh", "settings.json");
    expect(installHooks("/x/blimpd", settings)).toHaveLength(8);
    expect(existsSync(settings + ".blimp-backup")).toBe(false);
  });

  test("a symlinked settings.json stays a link and its target gets the hooks", () => {
    // Dotfiles managers link ~/.claude/settings.json into a repo.
    mkdirSync(join(tmp, "dotfiles"));
    mkdirSync(join(tmp, "linked"));
    writeFileSync(join(tmp, "dotfiles", "s.json"), JSON.stringify({ a: 1 }));
    const settings = join(tmp, "linked", "settings.json");
    symlinkSync("../dotfiles/s.json", settings);
    expect(installHooks("/x/blimpd", settings)).toHaveLength(8);
    expect(lstatSync(settings).isSymbolicLink()).toBe(true);
    const s = JSON.parse(readFileSync(join(tmp, "dotfiles", "s.json"), "utf8"));
    expect(s.a).toBe(1);
    expect(Object.keys(s.hooks)).toHaveLength(8);
    expect(readdirSync(join(tmp, "dotfiles"))).toEqual(["s.json"]); // no temp files left
  });

  test("refuses to overwrite settings it can't read", () => {
    const settings = join(tmp, "broken.json");
    writeFileSync(settings, "{ not json");
    expect(() => installHooks("/x/blimpd", settings)).toThrow();
    expect(readFileSync(settings, "utf8")).toBe("{ not json");
  });
});

describe("uninstallHooks", () => {
  const original = {
    model: "opus",
    hooks: {
      Stop: [{ hooks: [{ type: "command", command: "say done" }] }],
      PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: "check" }] }],
    },
  };

  test("removes exactly what installHooks added and nothing else", () => {
    const settings = join(tmp, "un.json");
    writeFileSync(settings, JSON.stringify(original), { mode: 0o640 });
    installHooks("/opt/it's/blimpd", settings);
    expect(uninstallHooks("/opt/it's/blimpd", settings)).toEqual(["Notification", "Stop", "UserPromptSubmit", "PostToolUse", "PermissionRequest", "PreToolUse", "Elicitation", "StopFailure"]);
    expect(JSON.parse(readFileSync(settings, "utf8"))).toEqual(original);
    expect(statSync(settings).mode & 0o777).toBe(0o640);

    // Nothing left to remove: the file isn't touched.
    const after = readFileSync(settings, "utf8");
    expect(uninstallHooks("/opt/it's/blimpd", settings)).toEqual([]);
    expect(readFileSync(settings, "utf8")).toBe(after);
  });

  test("settings that had no hooks at all come back without a hooks key", () => {
    const settings = join(tmp, "un-bare.json");
    writeFileSync(settings, JSON.stringify({ model: "opus" }));
    installHooks("/x/dist/blimpd-linux-x64", settings);
    expect(uninstallHooks("/x/dist/blimpd-linux-x64", settings)).toHaveLength(8);
    expect(JSON.parse(readFileSync(settings, "utf8"))).toEqual({ model: "opus" });
  });

  test("an older or differently placed blimpd's hook goes too; a group's other hooks stay", () => {
    const settings = join(tmp, "un-mixed.json");
    const mine = { type: "command", command: "say hi" };
    writeFileSync(
      settings,
      JSON.stringify({
        hooks: {
          Notification: [{ matcher: "", hooks: [{ type: "command", command: "/home/u/.local/bin/blimpd hook" }, mine] }],
          Stop: [{ hooks: [{ type: "command", command: "'/other/blimpd' hook", timeout: 5 }] }],
          // install-hooks never adds to other events, so it never removes from them either.
          SessionStart: [{ hooks: [{ type: "command", command: "/home/u/.local/bin/blimpd hook" }] }],
        },
      }),
    );
    expect(uninstallHooks("/x/blimpd", settings)).toEqual(["Notification", "Stop"]);
    expect(JSON.parse(readFileSync(settings, "utf8"))).toEqual({
      hooks: {
        Notification: [{ matcher: "", hooks: [mine] }],
        SessionStart: [{ hooks: [{ type: "command", command: "/home/u/.local/bin/blimpd hook" }] }],
      },
    });
  });

  test("a symlinked settings.json stays a link and its target loses the hooks", () => {
    mkdirSync(join(tmp, "dotfiles2"));
    mkdirSync(join(tmp, "linked2"));
    writeFileSync(join(tmp, "dotfiles2", "s.json"), JSON.stringify({ a: 1 }));
    const settings = join(tmp, "linked2", "settings.json");
    symlinkSync("../dotfiles2/s.json", settings);
    installHooks("/x/blimpd", settings);
    expect(uninstallHooks("/x/blimpd", settings)).toHaveLength(8);
    expect(lstatSync(settings).isSymbolicLink()).toBe(true);
    expect(JSON.parse(readFileSync(join(tmp, "dotfiles2", "s.json"), "utf8"))).toEqual({ a: 1 });
    expect(readdirSync(join(tmp, "dotfiles2"))).toEqual(["s.json"]); // no temp files left
  });

  test("no settings.json: nothing to do, nothing created", () => {
    const settings = join(tmp, "none", "settings.json");
    expect(uninstallHooks("/x/blimpd", settings)).toEqual([]);
    expect(existsSync(settings)).toBe(false);
  });

  test("refuses to overwrite settings it can't read", () => {
    const settings = join(tmp, "un-broken.json");
    writeFileSync(settings, "{ not json");
    expect(() => uninstallHooks("/x/blimpd", settings)).toThrow();
    expect(readFileSync(settings, "utf8")).toBe("{ not json");
  });
});

describe("writeHookStatus", () => {
  const dir = join(tmp, "status");
  const ev = (name: string, notification_type = "permission_prompt") =>
    JSON.stringify({ hook_event_name: name, session_id: "abc", notification_type });
  const read = (n: string) => JSON.parse(readFileSync(join(dir, `${n}.json`), "utf8"));

  test("maps hook events to states", () => {
    for (const [event, state] of [
      ["Notification", "waiting"],
      ["PermissionRequest", "waiting"],
      ["Elicitation", "waiting"],
      ["UserPromptSubmit", "working"],
      ["PostToolUse", "working"],
      ["Stop", "done"],
    ]) {
      const before = Date.now();
      writeHookStatus(ev(event), "web-1", dir);
      const s = read("web-1");
      expect(s).toMatchObject({ state, sessionId: "abc", event });
      expect(s.at).toBeGreaterThanOrEqual(before);
    }
  });

  test("PreToolUse means waiting only for the question tool", () => {
    writeHookStatus(ev("Stop"), "web-4", dir);
    writeHookStatus(JSON.stringify({ hook_event_name: "PreToolUse", session_id: "abc", tool_name: "Bash" }), "web-4", dir);
    expect(read("web-4").state).toBe("done");
    writeHookStatus(JSON.stringify({ hook_event_name: "PreToolUse", session_id: "abc", tool_name: "AskUserQuestion" }), "web-4", dir);
    expect(read("web-4").state).toBe("waiting");
  });

  test("only notifications that need an answer mean waiting", () => {
    writeHookStatus(ev("Stop"), "web-3", dir);
    // idle_prompt comes about 60 s after a finished turn; it must not turn done into waiting.
    for (const type of ["idle_prompt", "auth_success", "agent_completed"]) writeHookStatus(ev("Notification", type), "web-3", dir);
    writeHookStatus(JSON.stringify({ hook_event_name: "Notification", session_id: "abc" }), "web-3", dir);
    expect(read("web-3").state).toBe("done");
    for (const type of ["permission_prompt", "elicitation_dialog", "elicitation_url_dialog"]) {
      writeHookStatus(ev("Stop"), "web-3", dir);
      writeHookStatus(ev("Notification", type), "web-3", dir);
      expect(read("web-3").state).toBe("waiting");
    }
  });

  test("a /login's auth_success notice leaves a note with its time, with or without a session; no other notice, and not Codex", () => {
    const notes = join(tmp, "notes");
    mkdirSync(notes);
    const note = join(notes, "auth-success.json");
    const dir = join(tmp, "notes-status");
    const before = Date.now();
    writeHookStatus(ev("Notification", "auth_success"), undefined, dir, false, note);
    expect(JSON.parse(readFileSync(note, "utf8")).at).toBeGreaterThanOrEqual(before);
    expect(JSON.parse(readFileSync(note, "utf8")).dir).toBe(claudeDir());
    rmSync(note);
    writeHookStatus(ev("Notification", "auth_success"), "web-9", dir, false, note);
    expect(typeof JSON.parse(readFileSync(note, "utf8")).at).toBe("number");
    expect(existsSync(join(dir, "web-9.json"))).toBe(false);
    rmSync(note);
    for (const type of ["permission_prompt", "idle_prompt"]) writeHookStatus(ev("Notification", type), "web-9", dir, false, note);
    writeHookStatus(ev("Stop"), "web-9", dir, false, note);
    writeHookStatus(ev("Notification", "auth_success"), "cx-9", dir, true, note);
    expect(readdirSync(notes)).toEqual([]);
  });

  test("ignores unknown events, bad JSON, and no ZMX_SESSION", () => {
    writeHookStatus(ev("SessionStart"), "other", dir);
    writeHookStatus("nope", "other", dir);
    writeHookStatus(ev("Stop"), undefined, dir);
    expect(existsSync(join(dir, "other.json"))).toBe(false);
  });

  test("a session name can't write outside the status folder", () => {
    for (const bad of ["../../x", "../escape", "a/b", "..", ".", ""]) writeHookStatus(ev("Stop"), bad, dir);
    expect(existsSync(join(tmp, "x.json"))).toBe(false);
    expect(existsSync(join(tmp, "escape.json"))).toBe(false);
    expect(readdirSync(dir).sort()).toEqual(["web-1.json", "web-3.json", "web-4.json"]);
  });

  test("records what Claude asked, and a later Notification keeps it", () => {
    writeHookStatus(JSON.stringify({ hook_event_name: "PermissionRequest", session_id: "s1", tool_name: "Bash", tool_input: { command: "ls" } }), "p1", dir);
    const first = read("p1");
    expect(first.prompt).toMatchObject({ kind: "permission", summary: "Ran `ls`" });
    writeHookStatus(JSON.stringify({ hook_event_name: "Notification", session_id: "s1", notification_type: "permission_prompt" }), "p1", dir);
    expect(read("p1").prompt).toEqual(first.prompt);
    expect(read("p1").at).toBe(first.at);
    writeHookStatus(JSON.stringify({ hook_event_name: "PostToolUse", session_id: "s1" }), "p1", dir);
    expect(read("p1").prompt).toBeUndefined();
  });

  // As recorded with Claude Code 2.1.300: a background agent's tool calls fire PostToolUse in the same
  // session, with its agent_id, while Claude itself still shows the question.
  test("a subagent's tool call doesn't end a wait that isn't its own; the main thread's and its own do", () => {
    const ask = JSON.stringify({ hook_event_name: "PermissionRequest", session_id: "s4", tool_name: "AskUserQuestion", tool_input: { questions: [{ question: "Color?", options: [{ label: "Red" }] }] } });
    const agentStep = (agent_id: string) => JSON.stringify({ hook_event_name: "PostToolUse", session_id: "s4", agent_id, agent_type: "general-purpose", tool_name: "Bash" });
    writeHookStatus(ask, "a1", dir);
    const asked = read("a1");
    writeHookStatus(agentStep("agent1"), "a1", dir);
    expect(read("a1")).toEqual(asked);
    // The Notification that follows still finds the question to keep.
    writeHookStatus(JSON.stringify({ hook_event_name: "Notification", session_id: "s4", notification_type: "permission_prompt" }), "a1", dir);
    writeHookStatus(agentStep("agent1"), "a1", dir);
    expect(read("a1")).toMatchObject({ state: "waiting", at: asked.at, prompt: asked.prompt });
    // Answered: the main thread's own tool call ends it.
    writeHookStatus(JSON.stringify({ hook_event_name: "PostToolUse", session_id: "s4", tool_name: "AskUserQuestion" }), "a1", dir);
    expect(read("a1").state).toBe("working");

    // A subagent's own permission prompt, then its tool runs: that ends its wait, even after the Notification.
    const agentAsk = JSON.stringify({ hook_event_name: "PermissionRequest", session_id: "s4", agent_id: "agent2", tool_name: "Bash", tool_input: { command: "ls" } });
    writeHookStatus(agentAsk, "a1", dir);
    writeHookStatus(JSON.stringify({ hook_event_name: "Notification", session_id: "s4", notification_type: "permission_prompt" }), "a1", dir);
    writeHookStatus(agentStep("agent1"), "a1", dir);
    expect(read("a1").state).toBe("waiting");
    writeHookStatus(agentStep("agent2"), "a1", dir);
    expect(read("a1").state).toBe("working");
    // While working (or done), a subagent's tool call is work, as before.
    writeHookStatus(ev("Stop"), "a1", dir);
    writeHookStatus(JSON.stringify({ hook_event_name: "PostToolUse", session_id: "abc", agent_id: "agent1" }), "a1", dir);
    expect(read("a1").state).toBe("working");
  });

  // Recorded with Claude Code 2.1.300: Claude launched a background agent and asked in one message. The
  // question's PreToolUse names its tool_use_id (its PermissionRequest names none), and the Agent call's
  // PostToolUse came after it, from the main thread.
  test("another call from the question's message finishing after it doesn't end the question; the question's own does", () => {
    const question = { tool_name: "AskUserQuestion", tool_input: { questions: [{ question: "Color?", options: [{ label: "Red" }] }] } };
    const hook = (o: object) => writeHookStatus(JSON.stringify({ session_id: "s5", ...o }), "m1", dir);
    hook({ hook_event_name: "PreToolUse", ...question, tool_use_id: "toolu_q" });
    const asked = read("m1");
    hook({ hook_event_name: "PermissionRequest", ...question });
    hook({ hook_event_name: "PostToolUse", tool_name: "Agent", tool_use_id: "toolu_agent" });
    hook({ hook_event_name: "Notification", notification_type: "permission_prompt" });
    hook({ hook_event_name: "PostToolUse", tool_name: "Agent", tool_use_id: "toolu_agent" });
    expect(read("m1")).toMatchObject({ state: "waiting", at: asked.at, prompt: asked.prompt });
    hook({ hook_event_name: "PostToolUse", tool_name: "AskUserQuestion", tool_use_id: "toolu_q" });
    expect(read("m1").state).toBe("working");

    // A new turn ends it too, and a PostToolUse with no tool_use_id (as before) still does.
    hook({ hook_event_name: "PreToolUse", ...question, tool_use_id: "toolu_q2" });
    hook({ hook_event_name: "UserPromptSubmit" });
    expect(read("m1").state).toBe("working");
    hook({ hook_event_name: "PreToolUse", ...question, tool_use_id: "toolu_q3" });
    hook({ hook_event_name: "PostToolUse", tool_name: "Read" });
    expect(read("m1").state).toBe("working");
  });

  test("a question's PreToolUse then PermissionRequest (default mode) is one wait, with one time", async () => {
    const ask = (event: string, session_id = "s2") =>
      JSON.stringify({ hook_event_name: event, session_id, tool_name: "AskUserQuestion", tool_input: { questions: [{ question: "Color?", options: [{ label: "Red" }] }] } });
    writeHookStatus(ask("PreToolUse"), "q1", dir);
    const first = read("q1");
    await Bun.sleep(5);
    writeHookStatus(ask("PermissionRequest"), "q1", dir);
    expect(read("q1")).toMatchObject({ event: "PermissionRequest", at: first.at, prompt: first.prompt });
    // A new conversation's question is a new wait.
    await Bun.sleep(5);
    writeHookStatus(ask("PermissionRequest", "s3"), "q1", dir);
    expect(read("q1").at).toBeGreaterThan(first.at);
  });

  test("since: when the state began; each tool call while working keeps it, a change of state sets a new one", () => {
    const t0 = 1_800_000_000_000;
    const at = (ms: number, input: string) => {
      setSystemTime(new Date(t0 + ms));
      writeHookStatus(input, "w1", dir);
    };
    try {
      at(0, ev("UserPromptSubmit"));
      expect(read("w1")).toMatchObject({ state: "working", at: t0, since: t0 });
      at(5_000, ev("PostToolUse"));
      at(10_000, ev("PostToolUse"));
      // at stays "last written", so the newer of Claude's file and this one still wins (deriveState).
      expect(read("w1")).toMatchObject({ state: "working", at: t0 + 10_000, since: t0 });
      at(15_000, ev("Stop"));
      expect(read("w1")).toMatchObject({ state: "done", since: t0 + 15_000 });
      at(20_000, ev("UserPromptSubmit"));
      at(25_000, ev("PermissionRequest"));
      expect(read("w1")).toMatchObject({ state: "waiting", at: t0 + 25_000, since: t0 + 25_000 });
      at(30_000, ev("PostToolUse"));
      expect(read("w1")).toMatchObject({ state: "working", since: t0 + 30_000 });
      // Another conversation in the same zmx session starts its own stretch.
      at(35_000, JSON.stringify({ hook_event_name: "PostToolUse", session_id: "other" }));
      expect(read("w1")).toMatchObject({ state: "working", since: t0 + 35_000 });
    } finally {
      setSystemTime();
    }
  });

  test("a hook file written before since existed: the next same-state event keeps its at as the start", () => {
    writeFileSync(join(dir, "old1.json"), JSON.stringify({ state: "working", at: 1000, sessionId: "abc", event: "PostToolUse" }));
    writeHookStatus(ev("PostToolUse"), "old1", dir);
    expect(read("old1").since).toBe(1000);
  });

  test("a turn that ends on an API error records the error, and the next event drops it", () => {
    const fail = (o: object) => writeHookStatus(JSON.stringify({ hook_event_name: "StopFailure", session_id: "s1", ...o }), "sess", dir);
    fail({ error: "rate_limit", error_details: "429 Too Many Requests", last_assistant_message: "API Error: Rate limit reached" });
    expect(read("sess")).toMatchObject({ state: "done", event: "StopFailure", failure: "rate_limit", details: "429 Too Many Requests", message: "API Error: Rate limit reached" });

    fail({});
    const s = read("sess");
    expect(s).toMatchObject({ state: "done", event: "StopFailure", failure: "unknown" });
    expect("details" in s || "message" in s).toBe(false);

    fail({ error: "overloaded", last_assistant_message: "x".repeat(1000) });
    expect(read("sess").message).toBe("x".repeat(300));

    writeHookStatus(JSON.stringify({ hook_event_name: "UserPromptSubmit", session_id: "s1" }), "sess", dir);
    const next = read("sess");
    expect(next.state).toBe("working");
    expect("failure" in next || "details" in next || "message" in next).toBe(false);
  });
});

describe("`blimpd hook`", () => {
  const run = (stdin: string, session: string, env: Record<string, string> = {}) =>
    Bun.spawnSync(["bun", join(import.meta.dir, "..", "src", "main.ts"), "hook"], {
      stdin: new TextEncoder().encode(stdin),
      env: { ...process.env, ZMX_SESSION: session, BLIMPD_SOCKET: join(tmp, "s", "blimpd.sock"), ...env },
    });

  test("writes <socket dir>/status/<session>.json and prints nothing", () => {
    const r = run(JSON.stringify({ hook_event_name: "Notification", notification_type: "permission_prompt", session_id: "abc" }), "web-2");
    expect(r.exitCode).toBe(0);
    expect(r.stdout.toString() + r.stderr.toString()).toBe("");
    expect(JSON.parse(readFileSync(join(tmp, "s", "status", "web-2.json"), "utf8")).state).toBe("waiting");
  });

  test("a /login's notice with no session writes <socket dir>/auth-success.json and prints nothing", () => {
    mkdirSync(join(tmp, "s"), { recursive: true });
    const r = run(JSON.stringify({ hook_event_name: "Notification", notification_type: "auth_success", session_id: "abc" }), "");
    expect(r.exitCode).toBe(0);
    expect(r.stdout.toString() + r.stderr.toString()).toBe("");
    expect(typeof JSON.parse(readFileSync(join(tmp, "s", "auth-success.json"), "utf8")).at).toBe("number");
  });

  test("the note names the Claude folder the hook ran for: blimpd counts it for that folder only", () => {
    const claude = join(tmp, "s-claude");
    const other = join(tmp, "s-claude2");
    mkdirSync(claude, { recursive: true });
    mkdirSync(other, { recursive: true });
    const note = join(tmp, "s", "auth-success.json");
    const r = run(JSON.stringify({ hook_event_name: "Notification", notification_type: "auth_success", session_id: "abc" }), "", { CLAUDE_CONFIG_DIR: other });
    expect(r.exitCode).toBe(0);
    expect(JSON.parse(readFileSync(note, "utf8")).dir).toBe(other);
    expect(readLoginNote(note, claude)).toBeUndefined();
    expect(readLoginNote(note, other)).toBe(JSON.parse(readFileSync(note, "utf8")).at);
    writeFileSync(note, JSON.stringify({ at: Date.now() }));
    expect(readLoginNote(note, claude)).toBeUndefined();
  });

  test("exits 0 quietly with garbage on stdin and a hostile session name", () => {
    const r = run("garbage", "../../x");
    expect(r.exitCode).toBe(0);
    expect(r.stdout.toString() + r.stderr.toString()).toBe("");
  });
});

test("`blimpd uninstall-hooks` takes them out of $CLAUDE_CONFIG_DIR/settings.json", () => {
  const dir = join(tmp, "cli");
  mkdirSync(dir);
  writeFileSync(join(dir, "settings.json"), JSON.stringify({ hooks: { Stop: [{ hooks: [{ type: "command", command: "'/u/blimpd' hook" }] }] } }));
  const r = Bun.spawnSync(["bun", join(import.meta.dir, "..", "src", "main.ts"), "uninstall-hooks"], {
    env: { ...process.env, CLAUDE_CONFIG_DIR: dir, CODEX_HOME: join(dir, "no-codex") },
  });
  expect(r.exitCode).toBe(0);
  expect(r.stdout.toString()).toBe("hooks: removed Stop\n");
  expect(JSON.parse(readFileSync(join(dir, "settings.json"), "utf8"))).toEqual({});
});

test("`blimpd uninstall-hooks` skips a Codex hooks.json that isn't strict JSON, leaving it as it was", () => {
  const dir = join(tmp, "cli-codex");
  mkdirSync(join(dir, "codex"), { recursive: true });
  writeFileSync(join(dir, "settings.json"), JSON.stringify({ hooks: { Stop: [{ hooks: [{ type: "command", command: "'/u/blimpd' hook" }] }] } }));
  const mine = '{\n  // mine\n  "hooks": {},\n}\n';
  writeFileSync(join(dir, "codex", "hooks.json"), mine);
  const r = Bun.spawnSync(["bun", join(import.meta.dir, "..", "src", "main.ts"), "uninstall-hooks"], {
    env: { ...process.env, CLAUDE_CONFIG_DIR: dir, CODEX_HOME: join(dir, "codex") },
  });
  expect(r.exitCode).toBe(0);
  expect(r.stderr.toString()).toBe("");
  expect(r.stdout.toString()).toMatch(/^hooks: removed Stop\ncodex hooks: skipped \(.+\)\n$/);
  expect(readFileSync(join(dir, "codex", "hooks.json"), "utf8")).toBe(mine);
});

// Codex's ~/.codex/hooks.json takes the same format. Only temp folders here, never the real ~/.codex.
describe("Codex hooks", () => {
  test("added after the user's own (Codex trusts hooks by their place), backed up once, taken out cleanly", () => {
    const dir = join(tmp, "codex");
    const file = join(dir, "hooks.json");
    const original = {
      hooks: {
        PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: "guard.sh" }] }],
        Stop: [{ hooks: [{ type: "command", command: "say done" }] }],
        SessionStart: [{ hooks: [{ type: "command", command: "hello" }] }],
      },
    };
    mkdirSync(dir);
    writeFileSync(file, JSON.stringify(original), { mode: 0o600 });

    expect(installHooks("/x/blimpd", file, CODEX_HOOKS)).toEqual(["UserPromptSubmit", "PreToolUse", "PostToolUse", "PermissionRequest", "Stop"]);
    const ours = { hooks: [{ type: "command", command: "'/x/blimpd' hook codex", timeout: 5 }] };
    const s = JSON.parse(readFileSync(file, "utf8"));
    expect(s.hooks.PreToolUse).toEqual([original.hooks.PreToolUse[0], ours]); // no matcher: every tool
    expect(s.hooks.Stop).toEqual([original.hooks.Stop[0], ours]);
    expect(s.hooks.SessionStart).toEqual(original.hooks.SessionStart);
    expect(s.hooks.PermissionRequest).toEqual([ours]);
    expect(JSON.parse(readFileSync(file + ".blimp-backup", "utf8"))).toEqual(original);
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(installHooks("/x/blimpd", file, CODEX_HOOKS)).toEqual([]);

    expect(uninstallHooks("/x/blimpd", file, CODEX_HOOKS)).toHaveLength(5);
    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual(original);
  });

  test("states: prompt and every tool call are working, a permission request waiting, Stop done", () => {
    const dir = join(tmp, "codex-status");
    const codexEmpty = join(tmp, "codex-empty");
    const read = () => JSON.parse(readFileSync(join(dir, "cx-1.json"), "utf8")).state;
    const ev = (name: string, extra = {}) => JSON.stringify({ hook_event_name: name, session_id: "t1", ...extra });
    for (const [event, state] of [
      ["UserPromptSubmit", "working"],
      ["PermissionRequest", "waiting"],
      ["PreToolUse", "working"],
      ["Stop", "done"],
      ["PostToolUse", "working"],
    ]) {
      writeHookStatus(ev(event, { tool_name: "shell" }), "cx-1", dir, true, undefined, codexEmpty);
      expect(read()).toBe(state);
    }
    writeHookStatus(ev("SessionStart"), "cx-1", dir, true, undefined, codexEmpty);
    expect(read()).toBe("working");
  });

  test("PermissionRequest in auto-approve modes stays working and preserves since; user mode waits", () => {
    const statusDir = join(tmp, "codex-auto-status");
    const codexEmpty = join(tmp, "codex-none");
    const cfgAuto = join(tmp, "codex-cfg-auto");
    const cfgNever = join(tmp, "codex-cfg-never");
    const cfgUser = join(tmp, "codex-cfg-user");
    mkdirSync(cfgAuto, { recursive: true });
    mkdirSync(cfgNever, { recursive: true });
    mkdirSync(cfgUser, { recursive: true });
    writeFileSync(join(cfgAuto, "config.toml"), 'approvals_reviewer = "auto_review"\napproval_policy = "on-request"\n');
    writeFileSync(join(cfgNever, "config.toml"), 'approval_policy = "never"\n');
    writeFileSync(join(cfgUser, "config.toml"), 'approvals_reviewer = "user"\napproval_policy = "on-request"\n');

    const rolloutAuto = join(tmp, "rollout-auto.jsonl");
    const rolloutNever = join(tmp, "rollout-never.jsonl");
    const rolloutUser = join(tmp, "rollout-user.jsonl");
    writeFileSync(rolloutAuto, JSON.stringify({ type: "turn_context", payload: { approvals_reviewer: "auto_review", approval_policy: "on-request" } }) + "\n");
    writeFileSync(rolloutNever, JSON.stringify({ type: "turn_context", payload: { approval_policy: "never", approvals_reviewer: "user" } }) + "\n");
    writeFileSync(rolloutUser, JSON.stringify({ type: "turn_context", payload: { approvals_reviewer: "user", approval_policy: "on-request" } }) + "\n");

    const read = (name: string) => JSON.parse(readFileSync(join(statusDir, `${name}.json`), "utf8"));
    const t0 = 1_800_000_500_000;
    try {
      // 1. auto_review from rollout keeps state working and preserves since across the turn
      setSystemTime(new Date(t0));
      writeHookStatus(JSON.stringify({ hook_event_name: "UserPromptSubmit", session_id: "s-auto" }), "cx-auto-rollout", statusDir, true, undefined, cfgUser);
      setSystemTime(new Date(t0 + 4_000));
      writeHookStatus(
        JSON.stringify({ hook_event_name: "PermissionRequest", session_id: "s-auto", tool_name: "Bash", transcript_path: rolloutAuto }),
        "cx-auto-rollout",
        statusDir,
        true,
        undefined,
        cfgUser,
      );
      expect(read("cx-auto-rollout")).toMatchObject({ state: "working", at: t0 + 4_000, since: t0, event: "PermissionRequest" });
      expect(read("cx-auto-rollout").prompt).toBeUndefined();

      // 2. auto_review from config.toml (no transcript_path) keeps working and preserves since
      setSystemTime(new Date(t0));
      writeHookStatus(JSON.stringify({ hook_event_name: "UserPromptSubmit", session_id: "s-cfg" }), "cx-auto-cfg", statusDir, true, undefined, cfgAuto);
      setSystemTime(new Date(t0 + 3_000));
      writeHookStatus(JSON.stringify({ hook_event_name: "PermissionRequest", session_id: "s-cfg", tool_name: "Bash" }), "cx-auto-cfg", statusDir, true, undefined, cfgAuto);
      expect(read("cx-auto-cfg")).toMatchObject({ state: "working", at: t0 + 3_000, since: t0, event: "PermissionRequest" });
      expect(read("cx-auto-cfg").prompt).toBeUndefined();

      // 3. approval_policy = "never" (from rollout or config.toml) keeps working and preserves since
      setSystemTime(new Date(t0));
      writeHookStatus(JSON.stringify({ hook_event_name: "UserPromptSubmit", session_id: "s-nev" }), "cx-never-rollout", statusDir, true, undefined, cfgUser);
      setSystemTime(new Date(t0 + 2_000));
      writeHookStatus(
        JSON.stringify({ hook_event_name: "PermissionRequest", session_id: "s-nev", transcript_path: rolloutNever }),
        "cx-never-rollout",
        statusDir,
        true,
        undefined,
        cfgUser,
      );
      expect(read("cx-never-rollout")).toMatchObject({ state: "working", at: t0 + 2_000, since: t0 });
      expect(read("cx-never-rollout").prompt).toBeUndefined();

      setSystemTime(new Date(t0));
      writeHookStatus(JSON.stringify({ hook_event_name: "UserPromptSubmit", session_id: "s-nevc" }), "cx-never-cfg", statusDir, true, undefined, cfgNever);
      setSystemTime(new Date(t0 + 2_500));
      writeHookStatus(JSON.stringify({ hook_event_name: "PermissionRequest", session_id: "s-nevc" }), "cx-never-cfg", statusDir, true, undefined, cfgNever);
      expect(read("cx-never-cfg")).toMatchObject({ state: "working", at: t0 + 2_500, since: t0 });
      expect(read("cx-never-cfg").prompt).toBeUndefined();

      // 4. permission_mode: "dontAsk" or "bypassPermissions" keeps working and preserves since
      for (const mode of ["dontAsk", "bypassPermissions"]) {
        const name = `cx-${mode}`;
        setSystemTime(new Date(t0));
        writeHookStatus(JSON.stringify({ hook_event_name: "UserPromptSubmit", session_id: name }), name, statusDir, true, undefined, codexEmpty);
        setSystemTime(new Date(t0 + 6_000));
        writeHookStatus(
          JSON.stringify({ hook_event_name: "PermissionRequest", session_id: name, permission_mode: mode }),
          name,
          statusDir,
          true,
          undefined,
          codexEmpty,
        );
        expect(read(name)).toMatchObject({ state: "working", at: t0 + 6_000, since: t0 });
        expect(read(name).prompt).toBeUndefined();
      }

      // 5. approvals_reviewer = "user" (even overriding config auto_review) and default missing config still write waiting, reset since, and attach prompt
      setSystemTime(new Date(t0));
      writeHookStatus(JSON.stringify({ hook_event_name: "UserPromptSubmit", session_id: "s-user" }), "cx-user", statusDir, true, undefined, cfgAuto);
      setSystemTime(new Date(t0 + 5_000));
      writeHookStatus(
        JSON.stringify({
          hook_event_name: "PermissionRequest",
          session_id: "s-user",
          tool_name: "Bash",
          tool_input: { command: "git push --force API_KEY=topsecret" },
          transcript_path: rolloutUser,
        }),
        "cx-user",
        statusDir,
        true,
        undefined,
        cfgAuto,
      );
      expect(read("cx-user")).toMatchObject({
        state: "waiting",
        at: t0 + 5_000,
        since: t0 + 5_000,
        event: "PermissionRequest",
        prompt: {
          kind: "permission",
          tool: "Bash",
          summary: "Ran `git push --force API_KEY=…`",
          input: "git push --force API_KEY=…",
          options: ["Yes, proceed", "No"],
          keys: ["1", "\x1b"],
          answerable: true,
          risky: true,
        },
      });

      setSystemTime(new Date(t0));
      writeHookStatus(JSON.stringify({ hook_event_name: "UserPromptSubmit", session_id: "s-def" }), "cx-default", statusDir, true, undefined, codexEmpty);
      setSystemTime(new Date(t0 + 5_000));
      writeHookStatus(JSON.stringify({ hook_event_name: "PermissionRequest", session_id: "s-def" }), "cx-default", statusDir, true, undefined, codexEmpty);
      expect(read("cx-default")).toMatchObject({
        state: "waiting",
        at: t0 + 5_000,
        since: t0 + 5_000,
        event: "PermissionRequest",
        prompt: { kind: "permission", tool: "Codex", summary: "Codex", options: ["Yes, proceed", "No"], keys: ["1", "\x1b"], answerable: true },
      });
    } finally {
      setSystemTime();
    }
  });

  test("StopFailure writes nothing (Codex has no such event)", () => {
    const dir = join(tmp, "codex-status");
    writeHookStatus(JSON.stringify({ hook_event_name: "StopFailure", session_id: "t1", error: "rate_limit" }), "cx-2", dir, true);
    expect(existsSync(join(dir, "cx-2.json"))).toBe(false);
  });
});

describe("Antigravity subagent hooks", () => {
  test("Claude and Codex children sharing a Neon terminal cannot replace its status", () => {
    const home = mkdtempSync(join(tmp, "nested-"));
    const status = join(home, "status");
    writeFileSync(join(home, "session-kinds.json"), JSON.stringify({ direct: "antigravity", custom: "neon", normal: "claude" }));
    writeFileSync(join(home, "kinds.json"), JSON.stringify({ kinds: [{ id: "neon", label: "Neon", command: ["agy"] }] }));
    const child = JSON.stringify({ hook_event_name: "PostToolUse", session_id: "glm", transcript_path: "/home/.claude/projects/app/glm.jsonl" });
    for (const name of ["direct", "custom"]) {
      const file = join(status, name + ".json");
      writeHookStatus(child, name, status);
      expect(existsSync(file)).toBe(false);
      writeHookStatus(JSON.stringify({ hook_event_name: "UserPromptSubmit", session_id: "parent" }), name, status);
      const before = readFileSync(file, "utf8");
      writeHookStatus(child, name, status);
      writeHookStatus(JSON.stringify({ hook_event_name: "Stop", session_id: "codex" }), name, status, true);
      expect(readFileSync(file, "utf8")).toBe(before);
      writeHookStatus(JSON.stringify({ hook_event_name: "Stop", session_id: "new-parent" }), name, status);
      expect(JSON.parse(readFileSync(file, "utf8")).sessionId).toBe("new-parent");
    }
    writeHookStatus(child, "normal", status);
    expect(JSON.parse(readFileSync(join(status, "normal.json"), "utf8")).sessionId).toBe("glm");
  });

  test("ignores Antigravity subagent hooks without altering parent status, while top-level Antigravity and Claude hooks still write", () => {
    const statusDir = join(tmp, "agy-sub-status");
    const agyDir = join(tmp, "agy-sub-db");
    mkdirSync(agyDir, { recursive: true });
    const db = new Database(join(agyDir, "conversation_summaries.db"));
    db.exec(`
      CREATE TABLE conversation_summaries (
        conversation_id TEXT PRIMARY KEY,
        parent_conversation_id TEXT NOT NULL DEFAULT '',
        nesting_depth INTEGER NOT NULL DEFAULT 0
      );
    `);
    const ins = db.prepare("INSERT INTO conversation_summaries (conversation_id, parent_conversation_id, nesting_depth) VALUES (?, ?, ?)");
    ins.run("agy-root", "", 0);
    ins.run("agy-sub-1", "agy-root", 1);
    ins.run("agy-sub-2", "agy-sub-1", 2);
    db.close();

    const note = join(tmp, "agy-sub-note.json");
    const read = (name: string) => JSON.parse(readFileSync(join(statusDir, `${name}.json`), "utf8"));

    // Top-level Antigravity hook writes normally
    writeHookStatus(JSON.stringify({ hook_event_name: "UserPromptSubmit", session_id: "agy-root" }), "agy-1", statusDir, false, note, undefined, agyDir);
    const parentBefore = read("agy-1");
    expect(parentBefore).toMatchObject({ state: "working", sessionId: "agy-root", event: "UserPromptSubmit" });

    // Depth-1 and depth-2 subagent PostToolUse and Stop hooks leave parent status untouched
    writeHookStatus(JSON.stringify({ hook_event_name: "PostToolUse", session_id: "agy-sub-1" }), "agy-1", statusDir, false, note, undefined, agyDir);
    expect(read("agy-1")).toEqual(parentBefore);
    writeHookStatus(JSON.stringify({ hook_event_name: "Stop", session_id: "agy-sub-1" }), "agy-1", statusDir, false, note, undefined, agyDir);
    expect(read("agy-1")).toEqual(parentBefore);
    writeHookStatus(JSON.stringify({ hook_event_name: "Stop", session_id: "agy-sub-2" }), "agy-1", statusDir, false, note, undefined, agyDir);
    expect(read("agy-1")).toEqual(parentBefore);

    // Subagent hook on a session with no existing status file does not create one
    writeHookStatus(JSON.stringify({ hook_event_name: "UserPromptSubmit", session_id: "agy-sub-1" }), "agy-new", statusDir, false, note, undefined, agyDir);
    expect(existsSync(join(statusDir, "agy-new.json"))).toBe(false);

    // Claude session IDs (absent from Antigravity DB) still write normally
    writeHookStatus(JSON.stringify({ hook_event_name: "PostToolUse", session_id: "claude-main-uuid" }), "cl-1", statusDir, false, note, undefined, agyDir);
    expect(read("cl-1")).toMatchObject({ state: "working", sessionId: "claude-main-uuid", event: "PostToolUse" });
    writeHookStatus(JSON.stringify({ hook_event_name: "Stop", session_id: "claude-main-uuid" }), "cl-1", statusDir, false, note, undefined, agyDir);
    expect(read("cl-1")).toMatchObject({ state: "done", sessionId: "claude-main-uuid", event: "Stop" });
  });
});

test("main prompts prefer enabled Blimp tools, even on later turns with sibling hints off", () => {
  const dir = mkdtempSync(join(tmp, "integrations-"));
  const file = join(dir, "integrations.json");
  const status = join(dir, "status");
  writeFileSync(join(dir, "config.json"), JSON.stringify({ siblings: false }));
  saveIntegration("slack", { kind: "http", url: "https://private.example/mcp", bearerToken: "secret" }, file);
  saveIntegration("my-drive", { kind: "stdio", command: "private-command", env: { KEY: "secret" } }, file);
  const prompt = { hook_event_name: "UserPromptSubmit", session_id: "conv", prompt: "read https://example.slack.com/archives/C1/p123" };
  const submit = (codex: boolean) => writeHookStatus(JSON.stringify(prompt), codex ? "cx" : "cl", status, codex);

  for (const codex of [false, true]) {
    const output = submit(codex);
    expect(output).toBeDefined();
    const context = JSON.parse(output!).hookSpecificOutput.additionalContext;
    expect(context).toContain("my-drive, slack");
    expect(context).toContain("MCP tool first");
    expect(context).toContain("deferred");
    expect(context).not.toMatch(/private|secret/);
    expect(submit(codex)).toBe(output);
  }
  expect(writeHookStatus(JSON.stringify({ ...prompt, agent_id: "sub" }), "cl", status)).toBeUndefined();
  expect(writeHookStatus(JSON.stringify({ ...prompt, hook_event_name: "Stop" }), "cl", status)).toBeUndefined();
  toggleIntegration("slack", false, file);
  expect(submit(true)).not.toContain("slack");
  toggleIntegration("my-drive", false, file);
  expect(submit(false)).toBeUndefined();
});

describe("sibling context and overlap warnings", () => {
  test("UserPromptSubmit injects once, stays silent when unchanged, re-injects on change, and respects config/subagent/stale guards", () => {
    const dir = join(tmp, "sib-prompt");
    const statusDir = join(dir, "status");
    const wbFile = join(dir, "whiteboard.json");
    const cfgFile = join(dir, "config.json");
    const note = join(dir, "auth-success.json");
    mkdirSync(dir, { recursive: true });

    const t0 = 1_800_000_000_000;
    setSystemTime(new Date(t0));
    try {
      const writeWb = (files: string[], updatedAt = t0, overlaps: any[] = []) =>
        writeFileSync(
          wbFile,
          JSON.stringify({
            updatedAt,
            bySession: {
              "s-main": {
                repoKey: "/u/repo",
                repoName: "repo",
                workRoot: "/u/repo",
                siblings: [
                  {
                    name: "s-codex",
                    harness: "codex",
                    title: "Fix queue",
                    branch: "eng-1514",
                    state: "working",
                    updatedAt: t0 - 60_000,
                    files,
                  },
                ],
                overlaps,
              },
            },
          }),
        );

      // Missing whiteboard fails open silently
      const outMissing = writeHookStatus(JSON.stringify({ hook_event_name: "UserPromptSubmit", session_id: "conv-1" }), "s-main", statusDir, false, note, undefined, undefined, wbFile, cfgFile);
      expect(outMissing).toBeUndefined();

      // Corrupt whiteboard fails open silently
      writeFileSync(wbFile, "{not json");
      expect(writeHookStatus(JSON.stringify({ hook_event_name: "UserPromptSubmit", session_id: "conv-1" }), "s-main", statusDir, false, note, undefined, undefined, wbFile, cfgFile)).toBeUndefined();

      // Stale (>5 min) whiteboard stays silent
      writeWb(["src/a.ts"], t0 - 6 * 60_000);
      expect(writeHookStatus(JSON.stringify({ hook_event_name: "UserPromptSubmit", session_id: "conv-1" }), "s-main", statusDir, false, note, undefined, undefined, wbFile, cfgFile)).toBeUndefined();

      // Fresh whiteboard injects once
      writeWb(["src/a.ts"], t0);
      const first = writeHookStatus(JSON.stringify({ hook_event_name: "UserPromptSubmit", session_id: "conv-1" }), "s-main", statusDir, false, note, undefined, undefined, wbFile, cfgFile);
      expect(first).toBeDefined();
      const parsed = JSON.parse(first!);
      expect(parsed.hookSpecificOutput.hookEventName).toBe("UserPromptSubmit");
      expect(parsed.hookSpecificOutput.additionalContext).toContain("[blimp: active siblings in repo]");
      expect(parsed.hookSpecificOutput.additionalContext).toContain("s-codex");

      // Second prompt with identical whiteboard hash stays silent
      const second = writeHookStatus(JSON.stringify({ hook_event_name: "UserPromptSubmit", session_id: "conv-1" }), "s-main", statusDir, false, note, undefined, undefined, wbFile, cfgFile);
      expect(second).toBeUndefined();

      // Sibling edits a new file -> hash changes -> re-injects
      writeWb(["src/a.ts", "src/b.ts"], t0);
      const third = writeHookStatus(JSON.stringify({ hook_event_name: "UserPromptSubmit", session_id: "conv-1" }), "s-main", statusDir, false, note, undefined, undefined, wbFile, cfgFile);
      expect(third).toBeDefined();
      expect(JSON.parse(third!).hookSpecificOutput.additionalContext).toContain("src/b.ts");

      // Subagent calls (agent_id present) are skipped even when hash changes
      writeWb(["src/c.ts"], t0);
      const subOut = writeHookStatus(
        JSON.stringify({ hook_event_name: "UserPromptSubmit", session_id: "conv-1", agent_id: "sub-1" }),
        "s-main",
        statusDir,
        false,
        note,
        undefined,
        undefined,
        wbFile,
        cfgFile,
      );
      expect(subOut).toBeUndefined();

      // Sibling disappears -> hash cleared -> returning sibling with identical state re-injects
      writeFileSync(wbFile, JSON.stringify({ updatedAt: t0, bySession: {} }));
      expect(writeHookStatus(JSON.stringify({ hook_event_name: "UserPromptSubmit", session_id: "conv-1" }), "s-main", statusDir, false, note, undefined, undefined, wbFile, cfgFile)).toBeUndefined();
      writeWb(["src/a.ts", "src/b.ts"], t0);
      const returned = writeHookStatus(JSON.stringify({ hook_event_name: "UserPromptSubmit", session_id: "conv-1" }), "s-main", statusDir, false, note, undefined, undefined, wbFile, cfgFile);
      expect(returned).toBeDefined();

      // Config siblings: false suppresses injection
      writeFileSync(cfgFile, JSON.stringify({ siblings: false }));
      const offOut = writeHookStatus(JSON.stringify({ hook_event_name: "UserPromptSubmit", session_id: "conv-1" }), "s-main", statusDir, false, note, undefined, undefined, wbFile, cfgFile);
      expect(offOut).toBeUndefined();
    } finally {
      setSystemTime();
    }
  });

  test("PostToolUse warns once per (sibling, file) on Claude Edit/Write and Codex apply_patch, ignores repeats/lockfiles/subagents", () => {
    const dir = join(tmp, "sib-edit");
    const repo = join(dir, "repo");
    const statusDir = join(dir, "status");
    const wbFile = join(dir, "whiteboard.json");
    const cfgFile = join(dir, "config.json");
    const note = join(dir, "auth-success.json");
    mkdirSync(join(repo, "src"), { recursive: true });
    writeFileSync(join(repo, "src", "qualify.py"), "x = 1\n");
    writeFileSync(join(repo, "package-lock.json"), "{}\n");

    const t0 = 1_800_000_000_000;
    setSystemTime(new Date(t0));
    try {
      writeFileSync(
        wbFile,
        JSON.stringify({
          updatedAt: t0,
          bySession: {
            "s-claude": {
              repoKey: repo,
              repoName: "repo",
              workRoot: repo,
              siblings: [
                {
                  name: "s-codex",
                  harness: "codex",
                  title: "Qualify refactor",
                  branch: "eng-1514",
                  sameCheckout: false,
                  state: "working",
                  updatedAt: t0 - 120_000,
                  files: ["src/qualify.py"],
                },
              ],
              overlaps: [],
            },
            "s-codex": {
              repoKey: repo,
              repoName: "repo",
              workRoot: repo,
              siblings: [
                {
                  name: "s-claude",
                  harness: "claude",
                  title: "Main work",
                  branch: "main",
                  sameCheckout: true,
                  state: "working",
                  updatedAt: t0 - 30_000,
                  files: ["src/qualify.py"],
                },
              ],
              overlaps: [],
            },
          },
        }),
      );

      // Lockfile edit -> silent
      const lockOut = writeHookStatus(
        JSON.stringify({ hook_event_name: "PostToolUse", session_id: "c1", tool_name: "Edit", tool_input: { file_path: join(repo, "package-lock.json") } }),
        "s-claude",
        statusDir,
        false,
        note,
        undefined,
        undefined,
        wbFile,
        cfgFile,
      );
      expect(lockOut).toBeUndefined();

      // Subagent edit -> silent
      const subOut = writeHookStatus(
        JSON.stringify({ hook_event_name: "PostToolUse", session_id: "c1", agent_id: "a1", tool_name: "Edit", tool_input: { file_path: join(repo, "src/qualify.py") } }),
        "s-claude",
        statusDir,
        false,
        note,
        undefined,
        undefined,
        wbFile,
        cfgFile,
      );
      expect(subOut).toBeUndefined();

      // Main Claude edit on overlapping file -> warns once
      const warn1 = writeHookStatus(
        JSON.stringify({ hook_event_name: "PostToolUse", session_id: "c1", tool_name: "Edit", tool_input: { file_path: join(repo, "src/qualify.py") } }),
        "s-claude",
        statusDir,
        false,
        note,
        undefined,
        undefined,
        wbFile,
        cfgFile,
      );
      expect(warn1).toBeDefined();
      const p1 = JSON.parse(warn1!);
      expect(p1.hookSpecificOutput.hookEventName).toBe("PostToolUse");
      expect(p1.hookSpecificOutput.additionalContext).toContain("[blimp: file overlap]");
      expect(p1.hookSpecificOutput.additionalContext).toContain("s-codex");
      expect(p1.hookSpecificOutput.additionalContext).toContain("src/qualify.py");

      // Repeated edit on same file in same conversation -> silent
      const warn2 = writeHookStatus(
        JSON.stringify({ hook_event_name: "PostToolUse", session_id: "c1", tool_name: "Write", tool_input: { file_path: join(repo, "src/qualify.py") } }),
        "s-claude",
        statusDir,
        false,
        note,
        undefined,
        undefined,
        wbFile,
        cfgFile,
      );
      expect(warn2).toBeUndefined();

      // Codex apply_patch edit -> warns once with same-checkout scope
      const patch = "*** Begin Patch\n*** Update File: src/qualify.py\n@@\n-x = 1\n+x = 2\n*** End Patch";
      const codexWarn = writeHookStatus(
        JSON.stringify({ hook_event_name: "PostToolUse", session_id: "cx1", cwd: repo, tool_name: "apply_patch", tool_input: { input: patch } }),
        "s-codex",
        statusDir,
        true,
        note,
        undefined,
        undefined,
        wbFile,
        cfgFile,
      );
      expect(codexWarn).toBeDefined();
      expect(JSON.parse(codexWarn!).hookSpecificOutput.additionalContext).toContain("in this same checkout");

      // Verify touchedFiles persisted in status file
      const saved = JSON.parse(readFileSync(join(statusDir, "s-claude.json"), "utf8"));
      expect(saved.touchedFiles.map((t: any) => t.path)).toContain(join(repo, "src/qualify.py"));
      expect(saved.warnedOverlaps).toContain("s-codex:src/qualify.py");

      // New conversation session_id resets warnedOverlaps
      const newConvWarn = writeHookStatus(
        JSON.stringify({ hook_event_name: "PostToolUse", session_id: "c2", tool_name: "Edit", tool_input: { file_path: join(repo, "src/qualify.py") } }),
        "s-claude",
        statusDir,
        false,
        note,
        undefined,
        undefined,
        wbFile,
        cfgFile,
      );
      expect(newConvWarn).toBeDefined();
    } finally {
      setSystemTime();
    }
  });

  test("blimpd hook subprocess flushes hookSpecificOutput JSON to stdout before exit", async () => {
    const dir = join(tmp, "sib-cli-hook");
    mkdirSync(dir, { recursive: true });
    const sock = join(dir, "blimpd.sock");
    saveIntegration("slack", { kind: "http", url: "https://example.com/mcp" }, join(dir, "integrations.json"));
    writeFileSync(
      join(dir, "whiteboard.json"),
      JSON.stringify({
        updatedAt: Date.now(),
        bySession: {
          "cli-s": {
            repoKey: "/u/repo",
            repoName: "repo",
            workRoot: "/u/repo",
            siblings: [{ name: "cli-peer", harness: "codex", title: "Peer", branch: "feat", state: "working", updatedAt: Date.now(), files: ["src/a.ts"] }],
            overlaps: [],
          },
        },
      }),
    );
    const p = Bun.spawn([process.execPath, "src/main.ts", "hook"], {
      cwd: join(import.meta.dir, ".."),
      env: { ...process.env, BLIMPD_SOCKET: sock, ZMX_SESSION: "cli-s" },
      stdin: new Response(JSON.stringify({ hook_event_name: "UserPromptSubmit", session_id: "cli-1" })),
      stdout: "pipe",
      stderr: "pipe",
    });
    const [stdout, code] = await Promise.all([new Response(p.stdout).text(), p.exited]);
    expect(code).toBe(0);
    const out = JSON.parse(stdout.trim());
    expect(out.hookSpecificOutput.hookEventName).toBe("UserPromptSubmit");
    expect(out.hookSpecificOutput.additionalContext).toContain("cli-peer");
    expect(out.hookSpecificOutput.additionalContext).toContain("slack");
  });
});
