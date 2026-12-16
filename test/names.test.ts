import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { conversations, projectFolderName } from "../src/folders";
import { addMessage, checkName, cleanPromptForNaming, follow, nameTick, newSummary, NAMING_ARGS, namesOn, namingPrompt, readNames, saveName, type Summary, wantsName } from "../src/names";
import { newCodexScan } from "../src/codexchat";
import { newAgyScan } from "../src/agychat";
import { Database } from "bun:sqlite";
import { listSessions, titleFromTranscript } from "../src/sessions";

const MIN = 60_000;
const now = 1_000_000_000_000;
const claude = { kind: "claude", state: "done" as const };

describe("wantsName", () => {
  const sum = { prompts: 1, replies: 1 };
  test("chatable Claude, Codex, and Antigravity sessions with a prompt and reply (or finished turn), never shells or coordinators", () => {
    expect(wantsName(claude, sum, undefined, now)).toBe(true);
    expect(wantsName({ kind: "claude-glm", state: "waiting" }, sum, undefined, now)).toBe(true);
    expect(wantsName({ kind: "claude-custom", state: "done" }, sum, undefined, now, { kinds: [{ id: "claude-custom", label: "Custom", command: ["my-claude"], env: {}, kind: "claude" }] })).toBe(true);
    expect(wantsName({ kind: "antigravity", state: "done" }, sum, undefined, now)).toBe(true);
    expect(wantsName({ kind: "gemini-neon", state: "done" }, sum, undefined, now, { kinds: [{ id: "gemini-neon", label: "Neon", command: ["agy"], env: {} }] })).toBe(true);
    expect(wantsName({ kind: "codex", state: "done" }, sum, undefined, now)).toBe(true);
    expect(wantsName({ kind: "codex", state: "working" }, sum, undefined, now)).toBe(true);
    expect(wantsName({ kind: "claude", state: "working" }, { prompts: 1, replies: 0 }, undefined, now)).toBe(false);
    expect(wantsName({ kind: "claude", state: "done" }, { prompts: 1, replies: 0 }, undefined, now)).toBe(true);
    expect(wantsName({ kind: "claude", state: "waiting" }, { prompts: 1, replies: 0 }, undefined, now)).toBe(false);
    expect(wantsName({ kind: "claude", state: "unknown" }, sum, undefined, now)).toBe(false);
    expect(wantsName({ kind: "codex-login", state: "done" }, sum, undefined, now)).toBe(false);
    expect(wantsName({ kind: "shell", state: "done" }, sum, undefined, now)).toBe(false);
    expect(wantsName({ kind: "antigravity", state: "done", coordinator: { workspace: "/w", channelId: "general" } }, sum, undefined, now)).toBe(false);
    expect(wantsName(claude, { prompts: 0, replies: 1 }, undefined, now)).toBe(false);
  });

  test("not one you named with /rename", () => {
    expect(wantsName(claude, sum, undefined, now, { custom: "mine" })).toBe(false);
  });

  test("again after 3 more prompts and 20 minutes, both", () => {
    const had = { name: "X", at: now - 20 * MIN, prompts: 2 };
    expect(wantsName(claude, { prompts: 5, replies: 4 }, had, now)).toBe(true);
    expect(wantsName(claude, { prompts: 4, replies: 4 }, had, now)).toBe(false);
    expect(wantsName(claude, { prompts: 9, replies: 9 }, { ...had, at: now - 19 * MIN }, now)).toBe(false);
  });

  test("a failed try waits 10 minutes", () => {
    expect(wantsName(claude, sum, undefined, now, { failedAt: now - 9 * MIN })).toBe(false);
    expect(wantsName(claude, sum, undefined, now, { failedAt: now - 10 * MIN })).toBe(true);
  });
});

describe("namingPrompt", () => {
  const sum = (): Summary => ({ scan: { offset: 0, dir: "", tools: new Map() }, prompts: 0, replies: 0, last: [] });

  test("title, first request, the last 3, the last reply; tool calls don't count", () => {
    const s = sum();
    let i = 0;
    const m = (role: "user" | "assistant", text: string) => addMessage(s, { id: String(i++), at: 0, role, text });
    m("user", "set up the repo");
    m("assistant", "done");
    addMessage(s, { id: "t", at: 0, role: "tool", name: "Bash", summary: "Ran `ls`", input: "ls SECRET-TOOL-INPUT", output: "SECRET-TOOL-OUTPUT" });
    for (const t of ["two", "three", "four"]) m("user", t);
    m("assistant", "the\nlatest   reply");
    expect([s.prompts, s.replies]).toEqual([4, 2]);
    const p = namingPrompt({ title: "Repo setup", ...s });
    expect(p).toContain("2 to 3 words, in Title Case");
    expect(p).toContain("Its title so far: Repo setup\nFirst request: set up the repo\nLatest requests, oldest first:\n- two\n- three\n- four\nLatest reply: the latest reply\n");
    expect(p).not.toContain("SECRET");
  });

  test("each piece cut to about 300 characters; the first request not twice", () => {
    const p = namingPrompt({ first: "a", last: ["a", "b".repeat(1000)], prompts: 2, reply: "c".repeat(1000) });
    expect(p).not.toContain("First request");
    expect(p).toContain(`- ${"b".repeat(300)}…\n`);
    expect(p).toContain(`reply: ${"c".repeat(300)}…\n`);
    expect(p).not.toContain("b".repeat(301));
  });
});

test("follow keeps the latest reply's id with its text", async () => {
  const dir = mkdtempSync(join(tmpdir(), "blimp-follow-"));
  const file = join(dir, "t.jsonl");
  const line = (o: object) => JSON.stringify({ timestamp: new Date().toISOString(), ...o }) + "\n";
  writeFileSync(file, line({ type: "user", uuid: "u1", message: { role: "user", content: "hi" } }) + line({ type: "assistant", uuid: "a1", message: { role: "assistant", content: [{ type: "text", text: "hello" }] } }));
  const s = newSummary();
  await follow(file, s);
  expect([s.reply, s.replyId]).toEqual(["hello", "a1#0"]); // chat.ts keys an assistant block by uuid#index
  rmSync(dir, { recursive: true, force: true });
});

describe("checkName", () => {
  test("quotes and trailing punctuation off", () => {
    expect(checkName("Mobile App Fixes\n")).toBe("Mobile App Fixes");
    expect(checkName('"Cost Optimization Work."')).toBe("Cost Optimization Work");
    expect(checkName("“Slack Thread Options”!")).toBe("Slack Thread Options");
    expect(checkName("**Repo Pen Test**")).toBe("Repo Pen Test");
    expect(checkName("Session Titles")).toBe("Session Titles");
    expect(checkName("Pen")).toBe("Pen");
  });

  test("anything else is ignored", () => {
    expect(checkName("")).toBeUndefined();
    expect(checkName("  \n")).toBeUndefined();
    expect(checkName("Here is a name:\nMobile App Fixes")).toBeUndefined();
    expect(checkName("Here is a name: Fixing The Mobile App Login Flow")).toBeUndefined(); // over 40
    expect(checkName("Phase 10 Dev Envs")).toBe("Phase 10 Dev Envs"); // 4 short words allowed
    expect(checkName("One Two Three Four Five")).toBeUndefined(); // 5 words rejected
    expect(checkName("Bell\x07 Name")).toBeUndefined();
    expect(checkName('"..."')).toBeUndefined();
  });
});

test("the model's arguments: haiku, no tools, nothing saved, no hooks, no MCPs", () => {
  expect(NAMING_ARGS.join(" ")).toBe('claude -p --model haiku --no-session-persistence --strict-mcp-config --tools  --max-turns 1 --settings {"disableAllHooks":true}');
});

describe("title order", () => {
  const line = (o: object) => JSON.stringify(o) + "\n";
  const prompt = line({ type: "user", message: { role: "user", content: "fix the login bug" } });

  test("your /rename, then blimp's name, then Claude's AI title, then the first prompt", () => {
    const ai = line({ type: "ai-title", aiTitle: "AI name" });
    expect(titleFromTranscript(prompt + ai + line({ type: "custom-title", customTitle: "mine" }), "Blimp Name")).toBe("mine");
    expect(titleFromTranscript(prompt + ai, "Blimp Name")).toBe("Blimp Name");
    expect(titleFromTranscript(prompt + ai)).toBe("AI name");
    expect(titleFromTranscript(prompt)).toBe("fix the login bug");
  });

  test("the session list and the Earlier list use the stored name", () => {
    const home = realpathSync(mkdtempSync(join(tmpdir(), "blimp-names-")));
    const cwd = join(home, "work");
    mkdirSync(cwd);
    const proj = join(home, "projects", projectFolderName(cwd));
    mkdirSync(proj, { recursive: true });
    mkdirSync(join(home, "sessions"));
    writeFileSync(join(proj, "s1.jsonl"), prompt + line({ type: "ai-title", aiTitle: "AI name" }));
    writeFileSync(join(proj, "s2.jsonl"), prompt);
    writeFileSync(join(home, "sessions", "42.json"), JSON.stringify({ sessionId: "s1", cwd, status: "idle" }));
    const names = { s1: { name: "Login Bug Fix", at: 1, prompts: 1 } };
    const zmxOut = `  name=w-1\tpid=42\tclients=0\tcreated=5\tcwd=${cwd}`;
    expect(listSessions(home, zmxOut, join(home, "status"), join(home, "memo.json"), names)[0].title).toBe("Login Bug Fix");
    expect(listSessions(home, zmxOut, join(home, "status"), join(home, "memo.json"), {})[0].title).toBe("AI name");
    const titles = Object.fromEntries(conversations(cwd, home, names).map((c) => [c.sessionId, c.title]));
    expect(titles).toEqual({ s1: "Login Bug Fix", s2: "fix the login bug" });
    rmSync(home, { recursive: true, force: true });
  });

  test("Codex and Antigravity sessions use stored names in live sessions and archived conversations", () => {
    const home = realpathSync(mkdtempSync(join(tmpdir(), "blimp-names-multi-")));
    try {
      const cwd = join(home, "work");
      mkdirSync(cwd);
      mkdirSync(join(home, "sessions"));
      mkdirSync(join(home, "status"));
      const cxDir = join(home, "codex");
      const agyDir = join(home, "agy");
      mkdirSync(join(cxDir, "sessions", "2026", "12", "16"), { recursive: true });
      mkdirSync(join(agyDir, "brain", "agy-1", ".system_generated", "logs"), { recursive: true });

      const cxId = "019c0000-0000-7000-8000-000000000901";
      const agyId = "agy-1";
      const rollout = join(cxDir, "sessions", "2026", "12", "16", `rollout-${cxId}.jsonl`);
      writeFileSync(rollout, "{}\n");
      const db = new Database(join(cxDir, "state_5.sqlite"));
      db.exec("CREATE TABLE threads (id TEXT PRIMARY KEY, rollout_path TEXT, cwd TEXT, title TEXT, updated_at_ms INTEGER);");
      db.prepare("INSERT INTO threads (id, rollout_path, cwd, title, updated_at_ms) VALUES (?, ?, ?, ?, ?)").run(
        cxId,
        rollout,
        cwd,
        "do you agree with what ^characterquilt-202635 is saying",
        Date.now(),
      );
      db.close();

      const agyDb = new Database(join(agyDir, "conversation_summaries.db"));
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
        .prepare(
          "INSERT INTO conversation_summaries (conversation_id, title, workspace_uris, status, last_modified_time) VALUES (?, ?, ?, ?, ?)",
        )
        .run(agyId, "Original Antigravity Title", JSON.stringify([`file://${cwd}`]), "CASCADE_RUN_STATUS_IDLE", new Date().toISOString());
      agyDb.close();

      writeFileSync(
        join(home, "status", "cx-1.json"),
        JSON.stringify({ state: "done", at: Date.now(), since: Date.now(), sessionId: cxId, event: "Stop" }),
      );
      writeFileSync(
        join(home, "status", "agy-s1.json"),
        JSON.stringify({ state: "done", at: Date.now(), since: Date.now(), sessionId: agyId, event: "Stop" }),
      );
      const createdSec = Math.floor((Date.now() - 10_000) / 1000);
      const zmxOut = [
        `  name=cx-1\tpid=77\tclients=0\tcreated=${createdSec}\tcwd=${cwd}\tcmd=codex`,
        `  name=agy-s1\tpid=78\tclients=0\tcreated=${createdSec}\tcwd=${cwd}\tcmd=agy`,
      ].join("\n");
      const names = {
        [cxId]: { name: "Parity Builder Review", at: 1, prompts: 1 },
        [agyId]: { name: "E2B Image Rebuild", at: 2, prompts: 1 },
      };

      const live = Object.fromEntries(
        listSessions(
          home,
          zmxOut,
          join(home, "status"),
          join(home, "memo.json"),
          names,
          { since: 0, seen: {} },
          {},
          false,
          false,
          {},
          {},
          agyDir,
          join(home, "conv.json"),
          join(home, "markers.json"),
          join(home, "kinds.json"),
          {},
          join(home, "threads.json"),
          cxDir,
        ).map((s) => [s.name, s]),
      );
      expect(live["cx-1"].title).toBe("Parity Builder Review");
      expect(live["agy-s1"].title).toBe("E2B Image Rebuild");

      const archived = conversations(
        cwd,
        home,
        names,
        { since: 0, seen: {} },
        {},
        agyDir,
        {},
        { kinds: [], glm: { model: "glm-5.4" } },
        cxDir,
      );
      expect(archived.find((c) => c.sessionId === cxId)?.title).toBe("Parity Builder Review");
      expect(archived.find((c) => c.sessionId === agyId)?.title).toBe("E2B Image Rebuild");

      // Without stored names, falls back to provider titles
      const archivedFallback = conversations(
        cwd,
        home,
        {},
        { since: 0, seen: {} },
        {},
        agyDir,
        {},
        { kinds: [], glm: { model: "glm-5.4" } },
        cxDir,
      );
      expect(archivedFallback.find((c) => c.sessionId === agyId)?.title).toBe("Original Antigravity Title");
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});

describe("cleanPromptForNaming and multi-harness nameTick", () => {
  test("strips upload paths and expands ^session references to live titles", () => {
    const refs = new Map([
      ["characterquilt-202635", "Project Scope And Integration"],
      ["codex-img", "@/Users/mbeato/.blimp/uploads/shot.png Check parser"],
    ]);
    expect(
      cleanPromptForNaming("@/Users/mbeato/.blimp/uploads/Photo-1.jpg do you agree with what ^characterquilt-202635 is saying", refs),
    ).toBe("do you agree with what Project Scope And Integration is saying");
    expect(cleanPromptForNaming("check ^characterquilt-202635. also ^codex-img.", refs)).toBe(
      "check Project Scope And Integration. also Check parser.",
    );
  });

  test("nameTick reads Codex and Antigravity transcripts, expands ^session refs, and saves AI names", async () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), "blimp-nametick-")));
    try {
      const cxRollout = join(dir, "codex.jsonl");
      writeFileSync(
        cxRollout,
        [
          JSON.stringify({
            timestamp: "2026-12-16T11:59:04.000Z",
            type: "event_msg",
            payload: { type: "item_completed", item: { type: "UserMessage", id: "u1", content: [{ type: "input_text", text: "do you agree with what ^other-1 is saying" }] } },
          }),
          JSON.stringify({
            timestamp: "2026-12-16T11:59:08.000Z",
            type: "response_item",
            payload: { type: "message", id: "a1", role: "assistant", content: [{ type: "output_text", text: "Checking the parity builder claims now." }] },
          }),
        ].join("\n") + "\n",
      );

      const agyLog = join(dir, "agy.jsonl");
      writeFileSync(
        agyLog,
        [
          JSON.stringify({ step_index: 0, created_at: "2026-12-16T12:00:00Z", type: "USER_INPUT", content: "<USER_REQUEST>\nfix e2b image build\n</USER_REQUEST>" }),
          JSON.stringify({ step_index: 1, created_at: "2026-12-16T12:00:05Z", type: "PLANNER_RESPONSE", content: "Rebuilding the E2B image." }),
        ].join("\n") + "\n",
      );

      const namesPath = join(dir, "names.json");
      const cfgPath = join(dir, "config.json");
      const seenPrompts: string[] = [];
      const sessions = [
        { name: "other-1", pid: 1, clients: 0, created: 1, dir, cmd: "agy", kind: "antigravity", harness: "antigravity", sessionId: "agy-ref", title: "Project Scope And Integration", status: "", state: "done" },
        { name: "cx-1", pid: 2, clients: 0, created: 2, dir, cmd: "codex", kind: "codex", harness: "codex", sessionId: "cx-id-1", transcript: cxRollout, title: "do you agree with what ^other-1 is saying", status: "", state: "done" },
      ] as any;

      await nameTick(
        async (p) => {
          seenPrompts.push(p);
          return p.includes("do you agree with what Project Scope And Integration") ? "Parity Claims Review" : "E2B Image Rebuild";
        },
        () => 1_797_450_000_000,
        {
          sessions,
          custom: [],
          dir,
          file: namesPath,
          cfgFile: cfgPath,
          transcriptFor: (s) =>
            s.sessionId === "agy-ref"
              ? { file: agyLog, parse: newAgyScan("").parse }
              : { file: cxRollout, parse: newCodexScan("").parse },
        },
      );
      await nameTick(
        async (p) => {
          seenPrompts.push(p);
          return p.includes("do you agree with what Project Scope And Integration") ? "Parity Claims Review" : "E2B Image Rebuild";
        },
        () => 1_797_450_005_000,
        {
          sessions,
          custom: [],
          dir,
          file: namesPath,
          cfgFile: cfgPath,
          transcriptFor: (s) =>
            s.sessionId === "agy-ref"
              ? { file: agyLog, parse: newAgyScan("").parse }
              : { file: cxRollout, parse: newCodexScan("").parse },
        },
      );

      expect(seenPrompts.some((p) => p.includes("Project Scope And Integration"))).toBe(true);
      expect(readNames(namesPath)).toMatchObject({
        "agy-ref": { name: "E2B Image Rebuild", prompts: 1 },
        "cx-id-1": { name: "Parity Claims Review", prompts: 1 },
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("names.json and config.json", () => {
  test("600, through a temp file, the 500 newest kept", () => {
    const dir = mkdtempSync(join(tmpdir(), "blimp-names-"));
    const file = join(dir, "names.json");
    for (let i = 0; i < 503; i++) saveName(`s${i}`, { name: `N ${i}`, at: 1000 + i, prompts: 1 }, file);
    expect(statSync(file).mode & 0o777).toBe(0o600);
    const all = readNames(file);
    expect(Object.keys(all).length).toBe(500);
    expect(all.s0).toBeUndefined();
    expect(all.s502).toEqual({ name: "N 502", at: 1502, prompts: 1 });
    writeFileSync(file, "{ not json");
    expect(readNames(file)).toEqual({});
    rmSync(dir, { recursive: true, force: true });
  });

  test('on unless config.json says "names": false', () => {
    const dir = mkdtempSync(join(tmpdir(), "blimp-names-"));
    const file = join(dir, "config.json");
    expect(namesOn(file)).toBe(true);
    writeFileSync(file, JSON.stringify({ names: false }));
    expect(namesOn(file)).toBe(false);
    writeFileSync(file, JSON.stringify({ names: true, other: 1 }));
    expect(namesOn(file)).toBe(true);
    writeFileSync(file, "nope");
    expect(namesOn(file)).toBe(true);
    expect(readFileSync(file, "utf8")).toBe("nope");
    rmSync(dir, { recursive: true, force: true });
  });
});
