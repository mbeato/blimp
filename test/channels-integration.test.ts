import { afterEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { bindThreadChannel, createChannel, readChannels, resolveBinding, setThreadPin } from "../src/channels";
import { codexConversations } from "../src/codex";
import { claudePreview, conversations, projectFolderName, readPastMessages } from "../src/folders";
import { listSessions, realDir } from "../src/sessions";
import { recordSegment } from "../src/threads";

const temps: string[] = [];
const makeTemp = () => {
  const d = realDir(mkdtempSync(join(tmpdir(), "blimp-ch-int-")));
  temps.push(d);
  return d;
};

afterEach(() => {
  while (temps.length) rmSync(temps.pop()!, { recursive: true, force: true });
});

describe("codexConversations", () => {
  test("lists non-archived, non-subagent Codex threads matching cwd/realPath ordered by updated_at desc", () => {
    const root = makeTemp();
    const repo = join(root, "repo");
    const linkRepo = join(root, "repo-link");
    const otherRepo = join(root, "other");
    mkdirSync(repo, { recursive: true });
    mkdirSync(otherRepo, { recursive: true });
    symlinkSync(repo, linkRepo);

    const codexHome = join(root, "codex");
    mkdirSync(codexHome, { recursive: true });
    const db = new Database(join(codexHome, "state_5.sqlite"));
    db.run(`
      CREATE TABLE threads (
        id TEXT PRIMARY KEY,
        rollout_path TEXT,
        cwd TEXT,
        title TEXT,
        model TEXT,
        reasoning_effort TEXT,
        tokens_used INTEGER,
        created_at_ms INTEGER,
        updated_at_ms INTEGER,
        created_at INTEGER,
        updated_at INTEGER,
        archived INTEGER DEFAULT 0,
        parent_thread_id TEXT
      )
    `);
    const ins = db.prepare(`
      INSERT INTO threads (id, rollout_path, cwd, title, model, created_at_ms, updated_at_ms, created_at, updated_at, archived, parent_thread_id)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    ins.run("cx-old", null, repo, "Older thread", "gpt-6-luna", 1_000_000, 1_000_500, null, null, 0, null);
    ins.run("cx-link", null, linkRepo, "Newest symlink thread", "gpt-6.2-astra", null, null, 2000, 2005, 0, "");
    ins.run("cx-archived", null, repo, "Archived thread", "gpt-6-luna", 3_000_000, 3_000_500, null, null, 1, null);
    ins.run("cx-subagent", null, repo, "Subagent thread", "gpt-6-luna", 3_000_000, 3_000_600, null, null, 0, "cx-link");
    ins.run("cx-other", null, otherRepo, "Other repo", "gpt-6-luna", 4_000_000, 4_000_500, null, null, 0, null);
    db.close();

    const list = codexConversations(repo, codexHome);
    expect(list.map((c) => c.id)).toEqual(["cx-link", "cx-old"]);
    expect(list[0]).toMatchObject({
      id: "cx-link",
      title: "Newest symlink thread",
      model: "gpt-6.2-astra",
      createdAt: 2_000_000,
      updatedAt: 2_005_000,
    });
    expect(list[1]).toMatchObject({
      id: "cx-old",
      title: "Older thread",
      createdAt: 1_000_000,
      updatedAt: 1_000_500,
    });

    // Querying via symlink also resolves to realPath
    expect(codexConversations(linkRepo, codexHome).map((c) => c.id)).toEqual(["cx-link", "cx-old"]);
    expect(codexConversations(repo, codexHome, 1).map((c) => c.id)).toEqual(["cx-link"]);
    expect(codexConversations("", codexHome)).toEqual([]);
    expect(codexConversations(repo, join(root, "missing-codex"))).toEqual([]);
  });

  test("tolerates older SQLite schemas missing archived or parent_thread_id columns", () => {
    const root = makeTemp();
    const repo = join(root, "repo");
    mkdirSync(repo, { recursive: true });
    const codexHome = join(root, "codex");
    mkdirSync(codexHome, { recursive: true });
    const db = new Database(join(codexHome, "state_5.sqlite"));
    db.run("CREATE TABLE threads (id TEXT PRIMARY KEY, cwd TEXT, title TEXT, updated_at INTEGER)");
    db.run("INSERT INTO threads (id, cwd, title, updated_at) VALUES (?, ?, ?, ?)", ["cx-min", repo, "Minimal schema", 5000]);
    db.close();

    const list = codexConversations(repo, codexHome);
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({ id: "cx-min", title: "Minimal schema", updatedAt: 5_000_000 });
  });
});

describe("conversations enrichment and multi-harness readPastMessages", () => {
  test("merges Claude, Antigravity, and Codex conversations with channel/pin bindings and Claude preview metadata", () => {
    const root = makeTemp();
    const repo = join(root, "repo");
    mkdirSync(repo, { recursive: true });

    const claudeHome = join(root, "claude");
    const claudeProj = join(claudeHome, "projects", projectFolderName(repo));
    mkdirSync(claudeProj, { recursive: true });

    const claudeId = "11111111-1111-4111-8111-111111111111";
    const longPrompt = "A".repeat(200);
    const claudeFile = join(claudeProj, `${claudeId}.jsonl`);
    writeFileSync(
      claudeFile,
      [
        "not valid json",
        JSON.stringify({ type: "system", timestamp: "2026-12-13T01:00:00.000Z" }),
        JSON.stringify({ type: "user", isMeta: true, timestamp: "2026-12-13T01:00:01.000Z", message: { role: "user", content: "Meta note" } }),
        JSON.stringify({ type: "user", timestamp: "2026-12-13T01:00:02.000Z", message: { role: "user", content: "<command-name>/clear</command-name>" } }),
        JSON.stringify({ type: "user", timestamp: "2026-12-13T01:00:03.000Z", cwd: repo, message: { role: "user", content: `  ${longPrompt}  ` } }),
        JSON.stringify({ type: "assistant", isSidechain: true, timestamp: "2026-12-13T01:00:04.000Z", message: { role: "assistant", model: "claude-haiku-4-5", content: [{ type: "text", text: "side" }] } }),
        JSON.stringify({ type: "assistant", timestamp: "2026-12-13T01:00:05.000Z", message: { role: "assistant", model: "<synthetic>", content: [{ type: "text", text: "No response requested." }] } }),
        JSON.stringify({ type: "assistant", timestamp: "2026-12-13T01:00:06.000Z", message: { id: "msg_1", role: "assistant", model: "claude-opus-4-7", content: [{ type: "thinking", thinking: "hmm" }] } }),
        JSON.stringify({ type: "assistant", timestamp: "2026-12-13T01:00:07.000Z", message: { id: "msg_1", role: "assistant", model: "claude-opus-4-7", content: [{ type: "text", text: "First reply" }] } }),
        JSON.stringify({ type: "assistant", timestamp: "2026-12-13T01:00:08.000Z", message: { id: "msg_2", role: "assistant", model: "claude-opus-4-7", content: [{ type: "text", text: "Second reply" }] } }),
      ].join("\n") + "\n",
    );
    utimesSync(claudeFile, Math.floor(Date.parse("2026-12-13T01:00:10.000Z") / 1000), Math.floor(Date.parse("2026-12-13T01:00:10.000Z") / 1000));

    const agyHome = join(root, "agy");
    mkdirSync(agyHome, { recursive: true });
    const agyId = "22222222-2222-4222-8222-222222222222";
    const agyDb = new Database(join(agyHome, "conversation_summaries.db"));
    agyDb.run(`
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
      )
    `);
    agyDb.run(
      "INSERT INTO conversation_summaries (conversation_id, title, workspace_uris, last_modified_time) VALUES (?, ?, ?, ?)",
      [agyId, "Agy review", JSON.stringify([`file://${repo}`]), "2026-12-13 01:00:20.000+00:00"],
    );
    agyDb.close();

    const codexHome = join(root, "codex");
    mkdirSync(codexHome, { recursive: true });
    const codexId = "33333333-3333-4333-8333-333333333333";
    const cxCreated = Date.parse("2026-12-13T01:00:15.000Z");
    const cxUpdated = Date.parse("2026-12-13T01:00:30.000Z");
    const cxDb = new Database(join(codexHome, "state_5.sqlite"));
    cxDb.run("CREATE TABLE threads (id TEXT PRIMARY KEY, cwd TEXT, title TEXT, model TEXT, created_at_ms INTEGER, updated_at_ms INTEGER, archived INTEGER)");
    cxDb.run(
      "INSERT INTO threads VALUES (?, ?, ?, ?, ?, ?, 0)",
      [codexId, repo, "Migration review", "gpt-6.2-astra", cxCreated, cxUpdated],
    );
    cxDb.close();

    const chFile = join(root, "channels.json");
    const reviews = createChannel(repo, "reviews", chFile, 1000);
    bindThreadChannel(repo, codexId, reviews.id, {}, chFile, 1100);
    setThreadPin(repo, codexId, true, {}, chFile, 1200);
    bindThreadChannel(repo, agyId, reviews.id, {}, chFile, 1300);

    const list = conversations(repo, claudeHome, {}, { since: 0, seen: {} }, {}, agyHome, {}, undefined, codexHome, chFile);
    expect(list.map((c) => c.sessionId)).toEqual([codexId, agyId, claudeId]);

    expect(list[0]).toMatchObject({
      sessionId: codexId,
      title: "Migration review",
      harness: "codex",
      model: "gpt-6.2-astra",
      pill: { harness: "codex", text: "Codex · GPT-6.2-Astra" },
      createdAt: cxCreated,
      updatedAt: cxUpdated,
      openingPrompt: "Migration review",
      channelId: reviews.id,
      pinned: true,
    });

    expect(list[1]).toMatchObject({
      sessionId: agyId,
      title: "Agy review",
      harness: "antigravity",
      channelId: reviews.id,
    });
    expect(list[1].pinned).toBeUndefined();

    expect(list[2]).toMatchObject({
      sessionId: claudeId,
      harness: "claude",
      channelId: "general",
      createdAt: Date.parse("2026-12-13T01:00:00.000Z"),
      replyCount: 2,
      openingPrompt: "A".repeat(160),
    });
    expect(list[2].openingPrompt?.length).toBe(160);
    expect(list[2].pinned).toBeUndefined();
  });

  test("claudePreview handles array content, tool_result entries, huge lines, and cache invalidation", () => {
    const root = makeTemp();
    const file = join(root, "preview.jsonl");
    const hugeTool = JSON.stringify({ type: "user", message: { role: "user", content: [{ type: "tool_result", content: "z".repeat(2_500_000) }] } });
    writeFileSync(
      file,
      [
        hugeTool,
        JSON.stringify({ type: "user", timestamp: "2026-12-13T03:00:00.000Z", message: { role: "user", content: [{ type: "text", text: "First array prompt" }] } }),
        JSON.stringify({ type: "assistant", timestamp: "2026-12-13T03:00:05.000Z", message: { id: "m1", role: "assistant", model: "claude-opus-4-7", content: [{ type: "text", text: "Reply 1" }] } }),
      ].join("\n") + "\n",
    );

    expect(claudePreview(file)).toEqual({
      createdAt: Date.parse("2026-12-13T03:00:00.000Z"),
      openingPrompt: "First array prompt",
      replyCount: 1,
    });

    appendFileSync(
      file,
      JSON.stringify({ type: "assistant", timestamp: "2026-12-13T03:00:10.000Z", message: { id: "m2", role: "assistant", model: "claude-opus-4-7", content: [{ type: "text", text: "Reply 2" }] } }) + "\n",
    );
    expect(claudePreview(file)).toEqual({
      createdAt: Date.parse("2026-12-13T03:00:00.000Z"),
      openingPrompt: "First array prompt",
      replyCount: 2,
    });
    expect(claudePreview(join(root, "missing.jsonl"))).toEqual({ replyCount: 0 });
  });

  test("readPastMessages reads Claude, Antigravity, and Codex transcripts and returns undefined when missing", async () => {
    const root = makeTemp();
    const repo = join(root, "repo");
    mkdirSync(repo, { recursive: true });

    const claudeHome = join(root, "claude");
    const claudeProj = join(claudeHome, "projects", projectFolderName(repo));
    mkdirSync(claudeProj, { recursive: true });
    const claudeId = "11111111-1111-4111-8111-111111111111";
    writeFileSync(
      join(claudeProj, `${claudeId}.jsonl`),
      [
        JSON.stringify({ type: "user", uuid: "cu1", timestamp: "2026-12-13T01:00:00.000Z", message: { role: "user", content: "Check Claude log" } }),
        JSON.stringify({ type: "assistant", uuid: "ca1", timestamp: "2026-12-13T01:00:05.000Z", message: { role: "assistant", model: "claude-opus-4-7", content: [{ type: "text", text: "Claude reply" }] } }),
      ].join("\n") + "\n",
    );

    const agyHome = join(root, "agy");
    const agyId = "22222222-2222-4222-8222-222222222222";
    const agyLogs = join(agyHome, "brain", agyId, ".system_generated", "logs");
    mkdirSync(agyLogs, { recursive: true });
    writeFileSync(
      join(agyLogs, "transcript.jsonl"),
      [
        JSON.stringify({ step_index: 1, type: "USER_INPUT", created_at: "2026-12-13T01:01:00Z", content: "<USER_REQUEST>\nCheck Agy log\n</USER_REQUEST>" }),
        JSON.stringify({ step_index: 2, type: "PLANNER_RESPONSE", created_at: "2026-12-13T01:01:05Z", content: "Agy reply" }),
      ].join("\n") + "\n",
    );

    const codexHome = join(root, "codex");
    const codexId = "33333333-3333-4333-8333-333333333333";
    const sessDir = join(codexHome, "sessions", "2026", "12", "13");
    mkdirSync(sessDir, { recursive: true });
    const rollout = join(sessDir, `rollout-2026-12-13-${codexId}.jsonl`);
    writeFileSync(
      rollout,
      [
        JSON.stringify({ timestamp: "2026-12-13T01:02:00.000Z", type: "event_msg", payload: { type: "item_completed", item: { type: "UserMessage", id: "xu1", content: [{ type: "input_text", text: "Review the migration script" }] } } }),
        JSON.stringify({ timestamp: "2026-12-13T01:02:05.000Z", type: "response_item", payload: { type: "message", id: "xa1", role: "assistant", content: [{ type: "output_text", text: "Looks safe, one index suggestion." }] } }),
      ].join("\n") + "\n",
    );
    const db = new Database(join(codexHome, "state_5.sqlite"));
    db.run("CREATE TABLE threads (id TEXT PRIMARY KEY, cwd TEXT, title TEXT, model TEXT, rollout_path TEXT, updated_at_ms INTEGER)");
    db.run("INSERT INTO threads VALUES (?, ?, ?, ?, ?, ?)", [codexId, repo, "Migration review", "gpt-6.2-astra", rollout, 1765587725000]);
    db.close();

    const opts = { claudeDir: claudeHome, agyDir: agyHome, codexDir: codexHome };

    const claudeMsgs = await readPastMessages(repo, claudeId, opts);
    expect(claudeMsgs?.map((m) => [m.role, "text" in m ? m.text : undefined])).toEqual([
      ["user", "Check Claude log"],
      ["assistant", "Claude reply"],
    ]);

    const agyMsgs = await readPastMessages(repo, agyId, opts);
    expect(agyMsgs?.map((m) => [m.role, "text" in m ? m.text : undefined])).toEqual([
      ["user", "Check Agy log"],
      ["assistant", "Agy reply"],
    ]);

    const codexMsgs = await readPastMessages(repo, codexId, opts);
    expect(codexMsgs?.map((m) => [m.role, "text" in m ? m.text : undefined])).toEqual([
      ["user", "Review the migration script"],
      ["assistant", "Looks safe, one index suggestion."],
    ]);

    expect(await readPastMessages(repo, codexId, { ...opts, limit: 1 })).toHaveLength(1);
    expect(await readPastMessages(repo, "99999999-9999-4999-8999-999999999999", opts)).toBeUndefined();
    expect(await readPastMessages(repo, "../escape", opts)).toBeUndefined();
  });
});

describe("listSessions workspaceDir, segmentIds, channel bindings, and promotion", () => {
  test("groups by launch workspace across worktree changes and promotes name/segment bindings", async () => {
    const root = makeTemp();
    const repo = join(root, "repo");
    const wt = join(root, "repo-wt");
    mkdirSync(repo, { recursive: true });

    const git = (cwd: string, ...args: string[]) => {
      const r = Bun.spawnSync(["git", "-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", ...args], { cwd, stdout: "pipe", stderr: "pipe" });
      if (r.exitCode !== 0) throw new Error(r.stderr.toString());
    };
    git(repo, "init", "-q", "-b", "main");
    writeFileSync(join(repo, "README.md"), "hello\n");
    git(repo, "add", ".");
    git(repo, "commit", "-q", "-m", "init");
    git(repo, "worktree", "add", "-q", wt, "-b", "feat-ch");

    const claudeHome = join(root, "claude");
    const blimpHome = join(root, "blimp");
    mkdirSync(join(claudeHome, "sessions"), { recursive: true });
    mkdirSync(join(claudeHome, "projects", projectFolderName(wt)), { recursive: true });
    mkdirSync(join(claudeHome, "projects", projectFolderName(repo)), { recursive: true });
    mkdirSync(join(blimpHome, "status"), { recursive: true });

    const sWt = "44444444-4444-4444-8444-444444444444";
    const sPrev = "55555555-5555-4555-8555-555555555555";
    const sCurr = "66666666-6666-4666-8666-666666666666";
    const sOuter = "77777777-7777-4777-8777-777777777777";

    // Claude starts in the parent workspace, then works inside a linked checkout of the nested repo.
    const outerStatus = join(claudeHome, "sessions", "104.json");
    writeFileSync(outerStatus, JSON.stringify({ sessionId: sOuter, cwd: root }));
    mkdirSync(join(claudeHome, "projects", projectFolderName(root)), { recursive: true });
    writeFileSync(
      join(claudeHome, "projects", projectFolderName(root), `${sOuter}.jsonl`),
      JSON.stringify({ type: "user", cwd: wt, gitBranch: "feat-ch", message: { role: "user", content: "review" } }) + "\n",
    );

    writeFileSync(join(claudeHome, "sessions", "101.json"), JSON.stringify({ sessionId: sWt, cwd: wt, status: "busy" }));
    writeFileSync(
      join(claudeHome, "projects", projectFolderName(wt), `${sWt}.jsonl`),
      JSON.stringify({ type: "user", cwd: wt, gitBranch: "feat-ch", message: { role: "user", content: "wt work" } }) + "\n",
    );

    writeFileSync(join(claudeHome, "sessions", "102.json"), JSON.stringify({ sessionId: sCurr, cwd: repo, status: "idle" }));
    writeFileSync(
      join(claudeHome, "projects", projectFolderName(repo), `${sCurr}.jsonl`),
      JSON.stringify({ type: "user", cwd: repo, gitBranch: "main", message: { role: "user", content: "switched" } }) + "\n",
    );

    const threadsPath = join(blimpHome, "threads.json");
    recordSegment(
      "main-sess",
      { kind: "claude", harness: "claude", label: "Claude · Opus", sessionId: sPrev, endedAt: 1000, switchedTo: "Codex" },
      "Switched Thread",
      threadsPath,
    );
    // Include duplicate of sPrev plus current sCurr to verify deduplication & filtering of current sessionId
    recordSegment(
      "main-sess",
      { kind: "claude", harness: "claude", label: "Claude · Sonnet", sessionId: sPrev, endedAt: 2000, switchedTo: "Claude" },
      undefined,
      threadsPath,
    );
    recordSegment(
      "main-sess",
      { kind: "claude", harness: "claude", label: "Claude", sessionId: sCurr, endedAt: 3000, switchedTo: "Claude" },
      undefined,
      threadsPath,
    );

    const chFile = join(blimpHome, "channels.json");
    const backend = createChannel(repo, "backend", chFile, 1000);
    const frontend = createChannel(repo, "frontend", chFile, 1100);
    const review = createChannel(root, "review", chFile, 1100);
    bindThreadChannel(root, sOuter, review.id, {}, chFile, 1150);
    // Bind wt-sess by name:<zmx> under canonical repo workspace, and pin it
    bindThreadChannel(repo, "name:wt-sess", backend.id, {}, chFile, 1200);
    setThreadPin(repo, "name:wt-sess", true, {}, chFile, 1300);
    // Bind main-sess via its prior segmentId sPrev
    bindThreadChannel(repo, sPrev, frontend.id, {}, chFile, 1400);

    const zmxOut = [
      `  name=wt-sess\tpid=101\tclients=1\tcreated=5\tcwd=${wt}\tcmd=claude`,
      `  name=main-sess\tpid=102\tclients=0\tcreated=6\tcwd=${repo}\tcmd=claude`,
      `  name=plain-sh\tpid=103\tclients=0\tcreated=7\tcwd=${repo}\tcmd=`,
      `  name=outer\tpid=104\tclients=0\tcreated=8\tstart_dir=${root}\tcmd=claude`,
    ].join("\n");

    const run = () =>
      listSessions(
        claudeHome,
        zmxOut,
        join(blimpHome, "status"),
        join(blimpHome, "no-memo.json"),
        {},
        { since: 0, seen: {} },
        {},
        true,
        true,
        {},
        {},
        join(root, "no-agy"),
        join(blimpHome, "no-conv.json"),
        join(blimpHome, "no-markers.json"),
        join(blimpHome, "no-kinds.json"),
        {},
        threadsPath,
        join(root, "no-codex"),
        chFile,
      );

    // Even on the very first call (before async work.main settles) AND with work=false,
    // linked worktree resolves to parent repo so bindings are never clobbered.
    const liteRows = listSessions(
      claudeHome,
      zmxOut,
      join(blimpHome, "status"),
      join(blimpHome, "no-memo.json"),
      {},
      { since: 0, seen: {} },
      {},
      false,
      false,
      {},
      {},
      join(root, "no-agy"),
      join(blimpHome, "no-conv.json"),
      join(blimpHome, "no-markers.json"),
      join(blimpHome, "no-kinds.json"),
      {},
      threadsPath,
      join(root, "no-codex"),
      chFile,
    );
    const liteByName = Object.fromEntries(liteRows.map((s) => [s.name, s]));
    expect(liteByName["wt-sess"].workspaceDir).toBe(repo);
    expect(liteByName["wt-sess"].channelId).toBe(backend.id);
    expect(liteByName["wt-sess"].pinned).toBe(true);
    expect(liteByName.outer.channelId).toBe(review.id);

    // First call triggers background rootOf() in work.ts; wait briefly until work.main is populated
    let rows = run();
    const deadline = Date.now() + 3000;
    while (!rows.find((r) => r.name === "wt-sess")?.work?.main && Date.now() < deadline) {
      await Bun.sleep(20);
      rows = run();
    }

    const byName = Object.fromEntries(rows.map((s) => [s.name, s]));
    expect(byName["wt-sess"].work?.main).toBe(repo);
    expect(byName["wt-sess"].workspaceDir).toBe(repo);
    expect(byName["wt-sess"].channelId).toBe(backend.id);
    expect(byName["wt-sess"].pinned).toBe(true);
    expect(byName.outer.work?.main).toBe(repo);
    expect(byName.outer.workspaceDir ?? byName.outer.dir).toBe(root);
    expect(byName.outer.channelId).toBe(review.id);

    // Keep the same workspace even if the process reports the new folder too.
    writeFileSync(outerStatus, JSON.stringify({ sessionId: sOuter, cwd: wt }));
    const moved = run().find((s) => s.name === "outer")!;
    expect(moved.workspaceDir ?? moved.dir).toBe(root);
    expect(moved.channelId).toBe(review.id);

    // Non-worktree session omits workspaceDir, keeps deduplicated prior segmentIds, promotes sPrev -> sCurr
    expect(byName["main-sess"].workspaceDir).toBeUndefined();
    expect(byName["main-sess"].segmentIds).toEqual([sPrev]);
    expect(byName["main-sess"].channelId).toBe(frontend.id);
    expect(byName["main-sess"].pinned).toBeUndefined();

    // Unbound shell session defaults to "general"
    expect(byName["plain-sh"].channelId).toBe("general");
    expect(byName["plain-sh"].pinned).toBeUndefined();

    // Verify bindings were promoted onto sWt and sCurr in channels.json
    const store = readChannels(chFile);
    expect(resolveBinding(store, repo, [sWt])).toEqual({ channelId: backend.id, pinned: true });
    expect(resolveBinding(store, repo, [sCurr])).toEqual({ channelId: frontend.id });
    expect(store.bindings["name:main-sess"]?.channelId).toBe(frontend.id);
  });

  test("respects BLIMPD_SOCKET when chFile param is omitted", () => {
    const root = makeTemp();
    const repo = join(root, "repo");
    const blimpHome = join(root, "blimp");
    const claudeHome = join(root, "claude");
    mkdirSync(repo, { recursive: true });
    mkdirSync(blimpHome, { recursive: true });
    mkdirSync(join(claudeHome, "sessions"), { recursive: true });

    const prevSock = process.env.BLIMPD_SOCKET;
    process.env.BLIMPD_SOCKET = join(blimpHome, "blimpd.sock");
    try {
      const ch = createChannel(repo, "ops");
      bindThreadChannel(repo, "name:sh-isolated", ch.id);
      const zmxOut = `  name=sh-isolated\tpid=999\tclients=0\tcreated=5\tcwd=${repo}\tcmd=`;
      const [row] = listSessions(claudeHome, zmxOut, join(blimpHome, "status"), join(blimpHome, "no-memo.json"), {}, { since: 0, seen: {} }, {}, false, false);
      expect(row.channelId).toBe(ch.id);
    } finally {
      if (prevSock === undefined) delete process.env.BLIMPD_SOCKET;
      else process.env.BLIMPD_SOCKET = prevSock;
    }
  });
});
