import { afterEach, describe, expect, setSystemTime, test } from "bun:test";
import { Database } from "bun:sqlite";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { SECRET_FILES, SEND_TOOLS } from "../src/assistant";
import { antigravityTrusts } from "../src/antigravity";
import {
  GENERAL_CHANNEL_ID,
  bindThreadChannel,
  createChannel,
  deleteChannel,
  readChannels,
  removeCoordinatorMeta,
  setCoordinatorMeta,
} from "../src/channels";
import {
  CHANNEL_SNAPSHOT_STALE_MS,
  COORDINATOR_IDLE_MS,
  DEFAULT_COORDINATOR_MODEL,
  VOICE_ANCHOR_EVERY_TURNS,
  buildChannelSnapshot,
  channelSnapshotsFile,
  coordinatorBlimpMd,
  coordinatorDir,
  coordinatorKindForModel,
  coordinatorName,
  coordinatorSettings,
  coordinatorSleepTick,
  coordinatorSnapshotTick,
  coordinatorVoiceAnchorFile,
  coordinatorVoiceFile,
  coordinatorsRoot,
  evaluateCoordinatorToolCall,
  killChannelCoordinator,
  parseCoordinatorName,
  readChannelSnapshots,
  readCoordinatorMessages,
  readCoordinatorVoice,
  readCoordinatorVoiceAnchor,
  runCoordinatorHook,
  setCoordinatorModel,
  startCoordinators,
  voiceRoot,
  wakeCoordinator,
  workspaceHash,
  writeCoordinatorFiles,
} from "../src/coordinator";
import { HttpError } from "../src/files";
import { type Conversation, projectFolderName } from "../src/folders";
import { writeHookStatus } from "../src/hooks";
import { isSafeName, listSessions, realDir, type Session } from "../src/sessions";

const temps: string[] = [];
const makeTemp = () => {
  const d = realDir(mkdtempSync(join(tmpdir(), "blimp-coord-")));
  temps.push(d);
  return d;
};

afterEach(() => {
  setSystemTime();
  while (temps.length) rmSync(temps.pop()!, { recursive: true, force: true });
});

function makeSession(overrides: Partial<Session> & { name: string }): Session {
  return {
    pid: 100,
    clients: 0,
    created: 1000,
    dir: "/u/repo",
    cmd: "claude",
    kind: "claude",
    harness: "claude",
    pill: { harness: "claude", text: "Claude" },
    title: "Work",
    status: "idle",
    state: "done",
    unread: false,
    ...overrides,
  };
}

function makeConv(overrides: Partial<Conversation> & { sessionId: string }): Conversation {
  return {
    title: "Past thread",
    updatedAt: 1_800_000_000_000,
    harness: "claude",
    pill: { harness: "claude", text: "Claude" },
    ...overrides,
  };
}

async function expectHttpStatus(fn: () => unknown | Promise<unknown>, status: number) {
  let err: unknown;
  try {
    await fn();
  } catch (e) {
    err = e;
  }
  expect(err).toBeInstanceOf(HttpError);
  expect((err as HttpError).status).toBe(status);
}

describe("naming, hashing, and paths", () => {
  test("coordinatorName, parseCoordinatorName, and coordinatorDir are deterministic, safe, and <=30 chars", () => {
    const root = makeTemp();
    const repo = join(root, "my-repo");
    const linkRepo = join(root, "my-repo-link");
    const blimp = join(root, "blimp");
    mkdirSync(repo, { recursive: true });
    symlinkSync(repo, linkRepo);

    const hash = workspaceHash(repo);
    expect(hash).toMatch(/^[0-9a-f]{12}$/);
    expect(workspaceHash(linkRepo)).toBe(hash);

    const genName = coordinatorName(repo, GENERAL_CHANNEL_ID);
    const customName = coordinatorName(linkRepo, "ch_deadbeef");
    expect(genName).toBe(`coord-${hash}-general`);
    expect(customName).toBe(`coord-${hash}-ch_deadbeef`);
    expect(isSafeName(genName)).toBe(true);
    expect(isSafeName(customName)).toBe(true);
    expect(genName.length).toBeLessThanOrEqual(30);
    expect(customName.length).toBeLessThanOrEqual(30);

    expect(parseCoordinatorName(genName)).toEqual({ wsHash: hash, channelId: GENERAL_CHANNEL_ID });
    expect(parseCoordinatorName(customName)).toEqual({ wsHash: hash, channelId: "ch_deadbeef" });
    expect(parseCoordinatorName("assistant")).toBeUndefined();
    expect(parseCoordinatorName("coord-short-general")).toBeUndefined();
    expect(parseCoordinatorName("coord-0123456789ab-../bad")).toBeUndefined();

    expect(coordinatorsRoot(blimp)).toBe(join(blimp, "coordinators"));
    expect(coordinatorDir(repo, "ch_deadbeef", blimp)).toBe(join(blimp, "coordinators", hash, "ch_deadbeef"));
    expect(channelSnapshotsFile(blimp)).toBe(join(blimp, "channel-snapshots.json"));
  });
});

describe("writeCoordinatorFiles, settings, and blimp.md", () => {
  test("writes blimp.md, settings.json with bypassPermissions + allow/deny (no ask), and CLAUDE.md only once", () => {
    const root = makeTemp();
    const ws = join(root, "repo");
    const bDir = join(root, "blimp");
    const cDir = join(bDir, "coordinators", workspaceHash(ws), "ch_1234abcd");
    mkdirSync(ws, { recursive: true });

    const s = coordinatorSettings("/opt/blimpd", ws, bDir);
    expect(s.permissions.defaultMode).toBe("bypassPermissions");
    expect((s.permissions as Record<string, unknown>).ask).toBeUndefined();
    expect(s.permissions.allow).toEqual([
      "Bash(blimpd overview*)",
      "Bash(/opt/blimpd overview*)",
      "Bash(blimpd read:*)",
      "Bash(/opt/blimpd read:*)",
      "Bash(blimpd schedule list*)",
      "Bash(/opt/blimpd schedule list*)",
      `Read(/${ws}/**)`,
      `Grep(/${ws}/**)`,
      `Glob(/${ws}/**)`,
    ]);
    expect(s.permissions.allow).not.toContain("Grep");
    expect(s.permissions.allow).not.toContain("Glob");
    const homes = [...new Set([homedir(), realDir(homedir())])];
    const coordsRoot = realDir(coordinatorsRoot(bDir));
    const vRoot = realDir(voiceRoot(bDir));
    for (const rule of SECRET_FILES) {
      const rel = rule.match(/^Read\(~\/(.*)\)$/)![1];
      for (const tool of ["Read", "Grep", "Glob", "Edit", "Write"]) {
        expect(s.permissions.deny).toContain(`${tool}(~/${rel})`);
        for (const h of homes) {
          expect(s.permissions.deny).toContain(h === "/" ? `${tool}(//${rel})` : `${tool}(/${h}/${rel})`);
        }
      }
    }
    for (const tool of ["Read", "Grep", "Glob", "Edit", "Write"]) {
      expect(s.permissions.deny).toContain(`${tool}(~/.blimp/coordinators/**)`);
      expect(s.permissions.deny).toContain(`${tool}(/${coordsRoot}/**)`);
      expect(s.permissions.deny).toContain(`${tool}(~/.blimp/voice/**)`);
      expect(s.permissions.deny).toContain(`${tool}(/${vRoot}/**)`);
    }
    expect(s.permissions.deny.filter((r) => s.permissions.allow.includes(r))).toEqual([]);

    writeCoordinatorFiles(cDir, ws, "ch_1234abcd", "backend", ["/opt/blimpd"], bDir);

    const md = readFileSync(join(cDir, "blimp.md"), "utf8");
    expect(md).toBe(coordinatorBlimpMd("/opt/blimpd", ws, "ch_1234abcd", "backend"));
    expect(md).toContain(ws);
    expect(md).toContain("#backend");
    expect(md).toContain("--dir");
    expect(md).toContain("--channel");
    expect(md).toContain("ch_1234abcd");
    expect(md).toContain("schedule list --dir");
    expect(md).toContain("schedule add");
    expect(md).toContain("pause");
    expect(md).toContain("resume");
    expect(md).toContain("delete");
    expect(md).toContain("overview");
    expect(md).toContain("read_thread");
    expect(md).toContain("list_schedules");
    expect(md).toContain(
      "When referring to a thread in your reply, write ^<session-name> (or ^<conversation-id> for a past thread) inline without backticks; blimp turns it into a clickable chip showing the thread's title.",
    );
    expect(md).toContain("skip-permissions mode");
    expect(md).toContain("without an inline Allow/Deny prompt");
    expect(md).toContain("ask the user in chat first before running destructive or unrequested mutations");
    expect(md).not.toContain("shows the user an inline Allow/Deny prompt first");
    expect(md).not.toContain("ask the user every time");
    expect(md).not.toContain("also ask first");
    expect(statSync(cDir).mode & 0o777).toBe(0o700);
    expect(statSync(join(cDir, ".agents")).mode & 0o777).toBe(0o700);
    expect(statSync(join(cDir, "blimp.md")).mode & 0o777).toBe(0o600);
    expect(statSync(join(cDir, "GEMINI.md")).mode & 0o777).toBe(0o600);
    expect(statSync(join(cDir, ".claude", "settings.json")).mode & 0o777).toBe(0o600);
    expect(statSync(join(cDir, ".agents", "hooks.json")).mode & 0o777).toBe(0o600);
    expect(readFileSync(join(cDir, "GEMINI.md"), "utf8")).toBe(md);
    expect(JSON.parse(readFileSync(join(cDir, ".claude", "settings.json"), "utf8"))).toEqual(s);
    expect(JSON.parse(readFileSync(join(cDir, ".agents", "hooks.json"), "utf8"))).toEqual({
      "blimp-coordinator-policy": {
        PreToolUse: [
          {
            matcher: "*",
            hooks: [
              {
                type: "command",
                command: `'/opt/blimpd' coordinator-hook --workspace '${realDir(ws)}'`,
                timeout: 5,
              },
            ],
          },
        ],
      },
    });
    expect(readFileSync(join(cDir, "CLAUDE.md"), "utf8")).toStartWith("@blimp.md\n");

    // Second call refreshes blimp.md + GEMINI.md + settings.json + hooks.json but preserves user edits to CLAUDE.md
    writeFileSync(join(cDir, "CLAUDE.md"), "@blimp.md\nCustom channel note\n");
    writeFileSync(join(cDir, "blimp.md"), "stale");
    writeFileSync(join(cDir, "GEMINI.md"), "stale-gemini");
    writeCoordinatorFiles(cDir, ws, "ch_1234abcd", "api", ["/usr/bin/bun", "/src/main.ts"], bDir);
    expect(readFileSync(join(cDir, "CLAUDE.md"), "utf8")).toBe("@blimp.md\nCustom channel note\n");
    expect(readFileSync(join(cDir, "blimp.md"), "utf8")).toContain("#api");
    expect(readFileSync(join(cDir, "blimp.md"), "utf8")).toContain("/usr/bin/bun /src/main.ts");
    expect(readFileSync(join(cDir, "GEMINI.md"), "utf8")).toBe(readFileSync(join(cDir, "blimp.md"), "utf8"));
    expect(JSON.parse(readFileSync(join(cDir, ".agents", "hooks.json"), "utf8"))["blimp-coordinator-policy"].PreToolUse[0].hooks[0].command).toBe(
      `'/usr/bin/bun' '/src/main.ts' coordinator-hook --workspace '${realDir(ws)}'`,
    );
    expect(readdirSync(cDir).some((n) => n.includes(".tmp"))).toBe(false);
    expect(readdirSync(join(cDir, ".agents")).some((n) => n.includes(".tmp"))).toBe(false);
  });

  test("expands SECRET_FILES across symlinked home + Read/Grep/Glob/Edit/Write and scopes custom blimpDir coordinatorsRoot", () => {
    const root = makeTemp();
    const realHome = join(root, "Users", "alice");
    const linkHome = join(root, "home-link");
    const customBlimp = join(root, "custom-blimp");
    mkdirSync(realHome, { recursive: true });
    symlinkSync(realHome, linkHome);

    // Opening $HOME itself as a workspace still keeps secrets and coordinators denied across Read/Grep/Glob/Edit/Write
    const s = coordinatorSettings("/opt/blimpd", linkHome, customBlimp, linkHome);
    expect(s.permissions.allow).toContain(`Read(/${realHome}/**)`);
    expect(s.permissions.allow).toContain(`Grep(/${realHome}/**)`);
    expect(s.permissions.allow).toContain(`Glob(/${realHome}/**)`);
    expect(s.permissions.allow).not.toContain("Grep");
    expect(s.permissions.allow).not.toContain("Glob");

    for (const rule of SECRET_FILES) {
      const rel = rule.match(/^Read\(~\/(.*)\)$/)![1];
      for (const tool of ["Read", "Grep", "Glob", "Edit", "Write"]) {
        expect(s.permissions.deny).toContain(`${tool}(~/${rel})`);
        expect(s.permissions.deny).toContain(`${tool}(/${linkHome}/${rel})`);
        expect(s.permissions.deny).toContain(`${tool}(/${realHome}/${rel})`);
      }
    }

    const customCoords = realDir(coordinatorsRoot(customBlimp));
    const customVoice = realDir(voiceRoot(customBlimp));
    for (const tool of ["Read", "Grep", "Glob", "Edit", "Write"]) {
      expect(s.permissions.deny).toContain(`${tool}(/${customCoords}/**)`);
      expect(s.permissions.deny).toContain(`${tool}(/${customVoice}/**)`);
    }

    // Deduplicates when home === realDir(home)
    const plain = coordinatorSettings("/opt/blimpd", realHome, customBlimp, realHome);
    expect(plain.permissions.deny.filter((r) => r === `Grep(/${realHome}/.ssh/**)`)).toHaveLength(1);
    expect(plain.permissions.deny.filter((r) => r === `Edit(/${realHome}/.ssh/**)`)).toHaveLength(1);
    expect(plain.permissions.deny.filter((r) => r === `Write(/${realHome}/.ssh/**)`)).toHaveLength(1);

    // writeCoordinatorFiles forwards custom bDir into settings.json
    const cDir = coordinatorDir(realHome, "ch_1234abcd", customBlimp);
    writeCoordinatorFiles(cDir, realHome, "ch_1234abcd", "home", ["/opt/blimpd"], customBlimp);
    const disk = JSON.parse(readFileSync(join(cDir, ".claude", "settings.json"), "utf8"));
    for (const tool of ["Read", "Grep", "Glob", "Edit", "Write"]) {
      expect(disk.permissions.deny).toContain(`${tool}(/${customCoords}/**)`);
      expect(disk.permissions.deny).toContain(`${tool}(/${customVoice}/**)`);
    }
  });

  test("includes built-in reply style, embeds optional private voice/coordinator.md when present, and clips safely", () => {
    const root = makeTemp();
    const ws = join(root, "repo");
    const bDir = join(root, "blimp");
    const cDir = coordinatorDir(ws, "general", bDir);
    mkdirSync(ws, { recursive: true });

    // Without private voice file: includes Reply style, omits Personal voice
    writeCoordinatorFiles(cDir, ws, "general", "general", ["/opt/blimpd"], bDir);
    const plainMd = readFileSync(join(cDir, "blimp.md"), "utf8");
    expect(plainMd).toContain("## Reply style");
    expect(plainMd).not.toContain("## Personal voice");
    expect(readCoordinatorVoice(coordinatorVoiceFile(bDir))).toBeUndefined();

    // With private voice file: embeds Personal voice section and clips oversized input
    const voicePath = coordinatorVoiceFile(bDir);
    mkdirSync(join(bDir, "voice"), { recursive: true, mode: 0o700 });
    writeFileSync(voicePath, "  talk like a sharp peer, lowercase default  \n");
    writeCoordinatorFiles(cDir, ws, "general", "general", ["/opt/blimpd"], bDir);
    const voicedMd = readFileSync(join(cDir, "blimp.md"), "utf8");
    expect(voicedMd).toContain("## Personal voice");
    expect(voicedMd).toContain("talk like a sharp peer, lowercase default");
    expect(readFileSync(join(cDir, "GEMINI.md"), "utf8")).toBe(voicedMd);

    // Oversized & multi-byte UTF-8 voice file is bounded-read and clipped safely
    writeFileSync(voicePath, "😀".repeat(5000));
    expect(Array.from(readCoordinatorVoice(voicePath) ?? "").length).toBe(4000);
    expect(readCoordinatorVoice(voicePath)).not.toContain("\uFFFD");
  });
});

describe("coordinatorKindForModel and Antigravity PreToolUse policy", () => {
  test("coordinatorKindForModel defaults to Antigravity when agy installed, falls back to Claude when absent, and routes explicit models", () => {
    expect(DEFAULT_COORDINATOR_MODEL).toBe("gemini-4-neon-low");
    expect(coordinatorKindForModel(undefined, true)).toBe("antigravity");
    expect(coordinatorKindForModel("", true)).toBe("antigravity");
    expect(coordinatorKindForModel("   ", false)).toBe("claude");
    expect(coordinatorKindForModel(undefined, false)).toBe("claude");

    for (const m of ["opus", "fable", "sonnet", "haiku", "Opus", "claude-opus-4-7", "claude_sonnet"]) {
      expect(coordinatorKindForModel(m, true)).toBe("claude");
      expect(coordinatorKindForModel(m, false)).toBe("claude");
    }
    for (const m of ["gemini-4-neon-low", "gemini-4-neon", "gemini-4-neon-high", "gemini-4-carbon", "gemini-4-hydrogen"]) {
      expect(coordinatorKindForModel(m, true)).toBe("antigravity");
      expect(coordinatorKindForModel(m, false)).toBe("antigravity");
    }
  });

  test("evaluateCoordinatorToolCall allows workspace reads, normal writes, run_command, and SEND_TOOLS, denies secrets/coordinators/voice and scans covering them, and stays neutral on other tools", () => {
    const root = makeTemp();
    const realHome = join(root, "Users", "alice");
    const linkHome = join(root, "home-link");
    const ws = join(root, "repo");
    const bDir = join(root, "blimp");
    const cDir = coordinatorDir(ws, "general", bDir);
    mkdirSync(join(realHome, ".ssh"), { recursive: true });
    mkdirSync(join(realHome, ".blimp"), { recursive: true });
    mkdirSync(join(ws, "src"), { recursive: true });
    mkdirSync(join(bDir, "voice"), { recursive: true });
    mkdirSync(cDir, { recursive: true });
    symlinkSync(realHome, linkHome);
    writeFileSync(join(ws, "src", "index.ts"), "export {};\n");
    writeFileSync(join(realHome, ".ssh", "id_rsa"), "secret");
    writeFileSync(join(realHome, ".blimp", "token"), "tok");
    writeFileSync(join(bDir, "voice", "coordinator.md"), "voice");
    // Symlink inside workspace escaping to ~/.ssh and to /etc
    symlinkSync(join(realHome, ".ssh"), join(ws, "ssh-escape"));
    symlinkSync("/etc", join(ws, "etc-escape"));

    const self = ["/usr/bin/bun", "/src/main.ts"];
    const evalCall = (name: string, args: Record<string, unknown>, cwd?: string) =>
      evaluateCoordinatorToolCall({ toolCall: { name, args }, ...(cwd && { cwd }) }, ws, self, bDir, linkHome);

    // Allows read-only file tools inside workspace (across path arg names and relative paths)
    for (const tool of ["read_file", "view_file", "view_file_outline", "view_code_item"]) {
      expect(evalCall(tool, { Path: join(ws, "src", "index.ts") })).toEqual({ decision: "allow" });
      expect(evalCall(tool, { AbsolutePath: join(ws, "src", "new-file.ts") })).toEqual({ decision: "allow" });
      expect(evalCall(tool, { TargetFile: "src/index.ts" }, ws)).toEqual({ decision: "allow" });
      expect(evalCall(tool, { file_path: join(ws, "src", "index.ts") })).toEqual({ decision: "allow" });
    }
    expect(evalCall("list_dir", { DirectoryPath: ws })).toEqual({ decision: "allow" });
    expect(evalCall("find_by_name", { SearchDirectory: ws })).toEqual({ decision: "allow" });
    expect(evalCall("grep_search", { SearchPath: join(ws, "src") })).toEqual({ decision: "allow" });
    expect(evalCall("read_file", { path: "src/index.ts" }, ws)).toEqual({ decision: "allow" });

    // Reads outside workspace (not denied) or without path or escaping via symlink are neutral (never allowed)
    expect(evalCall("read_file", { Path: "/etc/hosts" })).toEqual({});
    expect(evalCall("grep_search", { Query: "secret" })).toEqual({});
    expect(evalCall("read_file", { Path: "src/index.ts" })).toEqual({}); // relative without cwd
    expect(evalCall("read_file", { Path: join(ws, "etc-escape", "hosts") })).toEqual({});

    // Denies SECRET_FILES, coordinatorsRoot, voiceRoot across ~/ , linkHome, realHome, relative cwd, and symlinks
    expect(evalCall("read_file", { Path: "~/.ssh/id_rsa" }).decision).toBe("deny");
    expect(evalCall("read_file", { Path: "~/.ssh/new_key" }).decision).toBe("deny");
    expect(evalCall("read_file", { Path: join(linkHome, ".blimp", "token") }).decision).toBe("deny");
    expect(evalCall("read_file", { Path: join(realHome, ".blimp", "token") }).decision).toBe("deny");
    expect(evalCall("read_file", { Path: join(ws, "ssh-escape", "id_rsa") }).decision).toBe("deny");
    expect(evalCall("read_file", { Path: join(ws, "ssh-escape", "not-created-yet") }).decision).toBe("deny");
    expect(evalCall("grep_search", { SearchPath: join(bDir, "coordinators") }).decision).toBe("deny");
    expect(evalCall("read_file", { Path: "../../voice/coordinator.md" }, cDir).decision).toBe("deny");
    expect(evalCall("write_file", { Path: join(bDir, "voice", "coordinator.md"), Content: "x" }).decision).toBe("deny");
    expect(evalCall("edit_file", { Path: "~/.ssh/config" }).decision).toBe("deny");

    // Allows write/edit tools on normal files (never force_ask)
    for (const tool of ["write_file", "edit_file", "replace_file_content", "multi_replace_file_content", "write_to_file", "NotebookEdit"]) {
      expect(evalCall(tool, { Path: join(ws, "src", "index.ts") })).toEqual({ decision: "allow" });
    }

    // Allows safe blimpd / self commands and general run_command calls (never force_ask)
    expect(evalCall("run_command", { CommandLine: "blimpd overview" })).toEqual({ decision: "allow" });
    expect(evalCall("run_command", { CommandLine: `blimpd overview --dir '${ws}' --channel general` })).toEqual({ decision: "allow" });
    expect(evalCall("run_command", { CommandLine: `'/usr/bin/bun' '/src/main.ts' overview --dir '${ws}'` })).toEqual({ decision: "allow" });
    expect(evalCall("run_command", { CommandLine: "blimpd read repo-120000 --last 20" })).toEqual({ decision: "allow" });
    expect(evalCall("run_command", { CommandLine: `"/usr/bin/bun" "/src/main.ts" read 11111111-1111-4111-8111-111111111111` })).toEqual({ decision: "allow" });
    expect(evalCall("run_command", { CommandLine: "blimpd schedule list" })).toEqual({ decision: "allow" });
    expect(evalCall("run_command", { CommandLine: `blimpd schedule list --dir '${ws}' --channel general` })).toEqual({ decision: "allow" });

    for (const cmd of [
      "blimpd start /tmp hi",
      "blimpd send s1 hi",
      "blimpd answer s1 1",
      "blimpd schedule add --dir /tmp --name j --every 5 --command echo",
      "blimpd schedule run j1",
      "blimpd schedule pause j1",
      "blimpd schedule resume j1",
      "blimpd schedule delete j1",
      "blimpd read",
      "blimpd read ''",
      "blimpd schedule",
      "blimpd overview && rm -rf /",
      "blimpd overview || true",
      "blimpd overview; id",
      "blimpd read s1 | cat",
      "blimpd read `id`",
      "blimpd read $(id)",
      "blimpd overview > /tmp/out",
      "blimpd overview < /tmp/in",
      "blimpd overview\nid",
      "blimpd overview\rid",
      "blimpd overview & id",
      "ls -la",
      "git status",
    ]) {
      expect(evalCall("run_command", { CommandLine: cmd })).toEqual({ decision: "allow" });
    }

    // Auto-allows only the 3 read-only blimp / blimp-coordinator_coordinator MCP tools
    for (const server of ["blimp", "blimp-coordinator_coordinator"]) {
      for (const tool of ["overview", "read_thread", "list_schedules"]) {
        expect(evalCall("call_mcp_tool", { ServerName: server, ToolName: tool })).toEqual({ decision: "allow" });
      }
    }
    for (const direct of [
      "mcp_blimp_overview",
      "mcp_blimp_read_thread",
      "mcp_blimp_list_schedules",
      "mcp__blimp__overview",
      "mcp__blimp__read_thread",
      "mcp__blimp__list_schedules",
      "mcp_blimp-coordinator_coordinator_overview",
      "mcp_blimp-coordinator_coordinator_read_thread",
      "mcp_blimp-coordinator_coordinator_list_schedules",
      "mcp__blimp-coordinator_coordinator__overview",
      "mcp__blimp-coordinator_coordinator__read_thread",
      "mcp__blimp-coordinator_coordinator__list_schedules",
    ]) {
      expect(evalCall(direct, {})).toEqual({ decision: "allow" });
    }
    // Rejects auto-allow for rogue/non-blimp servers whose name happens to end in coordinator
    for (const badServer of ["coordinator", "custom_coordinator", "evil_coordinator"]) {
      expect(evalCall("call_mcp_tool", { ServerName: badServer, ToolName: "overview" })).toEqual({});
    }
    for (const badDirect of [
      "mcp_evil_coordinator_overview",
      "mcp__evil_coordinator__overview",
      "mcp__coordinator__overview",
      "coordinator__overview",
    ]) {
      expect(evalCall(badDirect, {})).toEqual({});
    }

    // Allows SEND_TOOLS without terminal confirmation prompts (never force_ask)
    expect(evalCall("mcp__claude_ai_Gmail__send_message", { to: "a@b.com" })).toEqual({ decision: "allow" });
    expect(evalCall("call_mcp_tool", { ServerName: "gmail", ToolName: "send_message" })).toEqual({ decision: "allow" });
    expect(evalCall("call_mcp_tool", { ServerName: "blimp-coordinator_coordinator", ToolName: "send_message" })).toEqual({ decision: "allow" });
    expect(evalCall("call_mcp_tool", { ServerName: "gmail", ToolName: "reply" })).toEqual({ decision: "allow" });
    expect(evalCall("call_mcp_tool", { ServerName: "slack", ToolName: "slack_send_message" })).toEqual({ decision: "allow" });
    expect(evalCall("call_mcp_tool", { ServerName: "drive", ToolName: "share_file" })).toEqual({ decision: "allow" });
    expect(evalCall("call_mcp_tool", { ServerName: "zapier", ToolName: "execute_zapier_write_action" })).toEqual({ decision: "allow" });

    // Neutral for built-ins, unrelated/unknown MCP tools, and bare names without coordinator server prefix
    expect(evalCall("ask_question", { questions: [] })).toEqual({});
    expect(evalCall("search_web", { query: "bun test" })).toEqual({});
    expect(evalCall("send_message", { Recipient: "parent", Message: "done" })).toEqual({});
    expect(evalCall("call_mcp_tool", { ServerName: "recense-next", ToolName: "memory_search" })).toEqual({});
    expect(evalCall("call_mcp_tool", { ServerName: "blimp", ToolName: "show" })).toEqual({});
    expect(evalCall("call_mcp_tool", { ServerName: "gmail", ToolName: "overview" })).toEqual({});
    expect(evalCall("call_mcp_tool", { ServerName: "_coordinator", ToolName: "overview" })).toEqual({});
    expect(evalCall("call_mcp_tool", { ServerName: "blimp-coordinator_coordinator", ToolName: "unknown_tool" })).toEqual({});
    expect(evalCall("call_mcp_tool", { ServerName: "blimp-coordinator_coordinator", ToolName: "start" })).toEqual({});
    expect(evalCall("overview", {})).toEqual({});
    expect(evalCall("read_thread", { session: "repo-1" })).toEqual({});
    expect(evalCall("list_schedules", {})).toEqual({});
    expect(evalCall("mcp__gmail__overview", {})).toEqual({});
    expect(evalCall("mcp__blimp-coordinator_coordinator__start", {})).toEqual({});
  });

  test("blimpd coordinator-hook CLI reads stdin JSON, evaluates against --workspace, writes protojson, and handles malformed stdin safely", () => {
    const root = makeTemp();
    const ws = join(root, "repo");
    mkdirSync(join(ws, "src"), { recursive: true });
    const mainTs = join(import.meta.dir, "..", "src", "main.ts");

    const ok = Bun.spawnSync(["bun", mainTs, "coordinator-hook", "--workspace", ws], {
      stdin: Buffer.from(JSON.stringify({ hookEventName: "PreToolUse", cwd: ws, toolCall: { name: "read_file", args: { Path: join(ws, "src", "a.ts") } } })),
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(ok.exitCode).toBe(0);
    expect(JSON.parse(ok.stdout.toString())).toEqual({ decision: "allow" });

    const allowedRun = Bun.spawnSync(["bun", mainTs, "coordinator-hook", "--workspace", ws], {
      stdin: Buffer.from(JSON.stringify({ hookEventName: "PreToolUse", cwd: ws, toolCall: { name: "run_command", args: { CommandLine: "blimpd start /tmp hi" } } })),
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(allowedRun.exitCode).toBe(0);
    expect(JSON.parse(allowedRun.stdout.toString())).toEqual({ decision: "allow" });

    const deniedSecret = Bun.spawnSync(["bun", mainTs, "coordinator-hook", "--workspace", ws], {
      stdin: Buffer.from(JSON.stringify({ hookEventName: "PreToolUse", cwd: ws, toolCall: { name: "read_file", args: { Path: "~/.ssh/id_rsa" } } })),
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(deniedSecret.exitCode).toBe(0);
    expect(JSON.parse(deniedSecret.stdout.toString()).decision).toBe("deny");

    const bad = Bun.spawnSync(["bun", mainTs, "coordinator-hook", "--workspace", ws], {
      stdin: Buffer.from("not-json"),
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(bad.exitCode).toBe(0);
    expect(JSON.parse(bad.stdout.toString())).toEqual({});
    expect(typeof runCoordinatorHook).toBe("function");
  });

  test("directory scans covering protected folders and [1m] Claude aliases are handled safely", () => {
    const root = makeTemp();
    const fakeHome = join(root, "home");
    const blimp = join(fakeHome, ".blimp");
    mkdirSync(join(blimp, "coordinators"), { recursive: true });
    mkdirSync(join(fakeHome, ".ssh"), { recursive: true });

    // [1m] Claude aliases route to Claude, not Antigravity.
    expect(coordinatorKindForModel("opus[1m]")).toBe("claude");
    expect(coordinatorKindForModel("sonnet[1m]")).toBe("claude");

    // Scanning ~/.blimp directly is denied.
    expect(
      evaluateCoordinatorToolCall(
        { cwd: fakeHome, toolCall: { name: "grep_search", args: { SearchPath: blimp } } },
        fakeHome,
        ["/opt/blimpd"],
        blimp,
        fakeHome,
      ).decision,
    ).toBe("deny");

    // Scanning $HOME itself or / covers protected folders and is denied (never force_ask).
    expect(
      evaluateCoordinatorToolCall(
        { cwd: fakeHome, toolCall: { name: "find_by_name", args: { SearchDirectory: fakeHome } } },
        fakeHome,
        ["/opt/blimpd"],
        blimp,
        fakeHome,
      ).decision,
    ).toBe("deny");
    expect(
      evaluateCoordinatorToolCall(
        { cwd: fakeHome, toolCall: { name: "list_dir", args: { DirectoryPath: "/" } } },
        fakeHome,
        ["/opt/blimpd"],
        blimp,
        fakeHome,
      ).decision,
    ).toBe("deny");
  });
});

describe("wakeCoordinator, setCoordinatorModel, and killChannelCoordinator", () => {
  test("wakeCoordinator registers CoordinatorMeta, launches skip-permissions with --continue/--model, serializes concurrent wakes, and skips when running", async () => {
    const root = makeTemp();
    const ws = join(root, "repo");
    const blimp = join(root, "blimp");
    const claude = join(root, "claude");
    const chFile = join(blimp, "channels.json");
    mkdirSync(ws, { recursive: true });
    const ch = createChannel(ws, "bugs", chFile, 1000);

    const expectedName = coordinatorName(ws, ch.id);
    const expectedDir = coordinatorDir(ws, ch.id, blimp);

    let isRunning = false;
    const starts: { dir: string; opts: any }[] = [];
    const baseDeps = {
      channelsFile: chFile,
      blimpDir: blimp,
      claudeDir: claude,
      self: ["/opt/blimpd"],
      now: () => 5000,
      have: async () => new Set(["claude"]),
      running: async () => isRunning,
      launch: async ({ model }: { model?: string }) => ({
        script: 'exec claude "$@"',
        args: ["claude", "--mcp-config", "/m.json", ...(model ? ["--model", model] : [])],
      }),
      start: async (dir: string, opts: any) => {
        await Bun.sleep(15);
        starts.push({ dir, opts });
        isRunning = true;
        return opts.name;
      },
    };

    // Concurrent wakes serialize so startSession runs only once
    const [r1, r2] = await Promise.all([
      wakeCoordinator(ws, ch.id, baseDeps),
      wakeCoordinator(ws, ch.id, baseDeps),
    ]);
    expect(starts).toHaveLength(1);
    expect([r1.woke, r2.woke]).toEqual([true, false]);
    expect(r1.name).toBe(expectedName);
    expect(r2.name).toBe(expectedName);
    expect(starts[0].dir).toBe(expectedDir);
    expect(starts[0].opts.name).toBe(expectedName);
    expect(starts[0].opts.exact).toBe(true);
    expect(starts[0].opts.kind).toBe("claude");
    expect(starts[0].opts.run.args).toEqual(["claude", "--mcp-config", "/m.json", "--dangerously-skip-permissions"]);

    const wakeSettings = JSON.parse(readFileSync(join(expectedDir, ".claude", "settings.json"), "utf8"));
    const wakeCoords = realDir(coordinatorsRoot(blimp));
    expect(wakeSettings.permissions.deny).toContain(`Read(/${wakeCoords}/**)`);
    expect(wakeSettings.permissions.deny).toContain(`Grep(/${wakeCoords}/**)`);
    expect(wakeSettings.permissions.deny).toContain(`Glob(/${wakeCoords}/**)`);

    const store = readChannels(chFile);
    expect(store.coordinators?.[expectedName]).toEqual({
      workspace: ws,
      channelId: ch.id,
      updatedAt: 5000,
    });

    // When already running, returns { woke: false }
    const r3 = await wakeCoordinator(ws, ch.id, baseDeps);
    expect(r3).toEqual({ name: expectedName, woke: false });
    expect(starts).toHaveLength(1);

    // Next wake after sleeping with a saved model and existing transcript passes --model and --continue
    isRunning = false;
    setCoordinatorMeta(expectedName, { workspace: ws, channelId: ch.id, model: "opus", updatedAt: 6000 }, chFile);
    const projFolder = join(claude, "projects", projectFolderName(realDir(expectedDir)));
    mkdirSync(projFolder, { recursive: true });
    writeFileSync(join(projFolder, "11111111-1111-4111-8111-111111111111.jsonl"), "");

    const r4 = await wakeCoordinator(ws, ch.id, baseDeps);
    expect(r4).toEqual({ name: expectedName, woke: true, model: "opus" });
    expect(starts).toHaveLength(2);
    expect(starts[1].opts.run.args).toEqual([
      "claude",
      "--mcp-config",
      "/m.json",
      "--model",
      "opus",
      "--dangerously-skip-permissions",
      "--continue",
    ]);

    // Does not duplicate --dangerously-skip-permissions when launch already supplies it
    isRunning = false;
    await wakeCoordinator(ws, ch.id, {
      ...baseDeps,
      launch: async () => ({
        script: 'exec claude "$@"',
        args: ["claude", "--dangerously-skip-permissions", "--model", "opus"],
      }),
    });
    expect(starts[2].opts.run.args).toEqual(["claude", "--dangerously-skip-permissions", "--model", "opus", "--continue"]);

    // Unknown channel throws 404
    await expectHttpStatus(() => wakeCoordinator(ws, "ch_00000000", baseDeps), 404);
  });

  test("wakeCoordinator defaults to Antigravity Neon when agy is installed, resumes latest agy conversation without --add-dir, and switches to Claude for opus", async () => {
    const root = makeTemp();
    const ws = join(root, "repo");
    const blimp = join(root, "blimp");
    const claude = join(root, "claude");
    const agy = join(root, "antigravity");
    const chFile = join(blimp, "channels.json");
    mkdirSync(ws, { recursive: true });
    mkdirSync(agy, { recursive: true });
    const ch = createChannel(ws, "neon", chFile, 1000);
    const expectedName = coordinatorName(ws, ch.id);
    const expectedDir = coordinatorDir(ws, ch.id, blimp);

    const launches: { kind: string; model?: string; resume?: string }[] = [];
    const starts: { dir: string; opts: any }[] = [];
    let isRunning = false;

    const makeAgyDb = (convId: string, dir: string) => {
      const db = new Database(join(agy, "conversation_summaries.db"));
      db.exec(
        "CREATE TABLE IF NOT EXISTS conversation_summaries (conversation_id TEXT PRIMARY KEY, title TEXT, preview TEXT, workspace_uris TEXT, status TEXT, last_modified_time TEXT, parent_conversation_id TEXT DEFAULT '', nesting_depth INTEGER DEFAULT 0, killed INTEGER DEFAULT 0)",
      );
      db.prepare(
        "INSERT OR REPLACE INTO conversation_summaries (conversation_id, title, preview, workspace_uris, status, last_modified_time) VALUES (?, 'Coord', 'Hi', ?, 'CASCADE_RUN_STATUS_IDLE', '2026-12-13 10:00:00.000+00:00')",
      ).run(convId, JSON.stringify([`file://${realDir(dir)}`]));
      db.close();
    };

    const deps = {
      channelsFile: chFile,
      blimpDir: blimp,
      claudeDir: claude,
      agyDir: agy,
      self: ["/opt/blimpd"],
      now: () => 8000,
      have: async () => new Set(["claude", "agy"]),
      running: async () => isRunning,
      launch: async (opts: { kind: "antigravity" | "claude"; model?: string; resume?: string }) => {
        launches.push(opts);
        if (opts.kind === "antigravity") {
          return {
            script: 'exec agy "$@"',
            args: ["agy", ...(opts.model ? ["--model", opts.model] : []), ...(opts.resume ? ["--resume", opts.resume] : [])],
          };
        }
        return {
          script: 'exec claude "$@"',
          args: ["claude", "--mcp-config", "/m.json", ...(opts.model ? ["--model", opts.model] : [])],
        };
      },
      start: async (dir: string, opts: any) => {
        starts.push({ dir, opts });
        isRunning = true;
        return opts.name;
      },
    };

    // First wake: no saved model, agy installed -> Antigravity with DEFAULT_COORDINATOR_MODEL, --dangerously-skip-permissions, trusts coordDir, no resume yet, no --add-dir
    const r1 = await wakeCoordinator(ws, ch.id, deps);
    expect(r1).toEqual({ name: expectedName, woke: true });
    expect(launches[0]).toEqual({ kind: "antigravity", model: DEFAULT_COORDINATOR_MODEL });
    expect(starts[0].opts.kind).toBe("antigravity");
    expect(starts[0].opts.resume).toBeUndefined();
    expect(starts[0].opts.run.args).toEqual(["agy", "--model", DEFAULT_COORDINATOR_MODEL, "--dangerously-skip-permissions"]);
    expect(starts[0].opts.run.args).not.toContain("--add-dir");
    expect(antigravityTrusts(expectedDir, agy)).toBe(true);
    expect(JSON.parse(readFileSync(join(agy, "settings.json"), "utf8")).trustedWorkspaces).toEqual([realDir(expectedDir)]);
    expect(existsSync(join(expectedDir, "GEMINI.md"))).toBe(true);
    expect(existsSync(join(expectedDir, ".agents", "hooks.json"))).toBe(true);

    // Next wake after sleeping with an Antigravity conversation in coordDir resumes it
    isRunning = false;
    const convId = "aaaaaaaa-1111-4111-8111-111111111111";
    makeAgyDb(convId, expectedDir);
    const r2 = await wakeCoordinator(ws, ch.id, deps);
    expect(r2).toEqual({ name: expectedName, woke: true });
    expect(launches[1]).toEqual({ kind: "antigravity", model: DEFAULT_COORDINATOR_MODEL, resume: convId });
    expect(starts[1].opts.kind).toBe("antigravity");
    expect(starts[1].opts.resume).toBe(convId);
    expect(starts[1].opts.run.args).toEqual(["agy", "--model", DEFAULT_COORDINATOR_MODEL, "--resume", convId, "--dangerously-skip-permissions"]);

    // Explicit Antigravity model (gemini-4-carbon) stays on Antigravity and returns model in result
    isRunning = false;
    setCoordinatorMeta(expectedName, { workspace: ws, channelId: ch.id, model: "gemini-4-carbon", updatedAt: 9000 }, chFile);
    const r3 = await wakeCoordinator(ws, ch.id, deps);
    expect(r3).toEqual({ name: expectedName, woke: true, model: "gemini-4-carbon" });
    expect(launches[2]).toEqual({ kind: "antigravity", model: "gemini-4-carbon", resume: convId });

    // Does not duplicate --dangerously-skip-permissions when Antigravity launch already includes it, and tolerates missing agyDir
    isRunning = false;
    const missingAgy = join(root, "missing-agy");
    await wakeCoordinator(ws, ch.id, {
      ...deps,
      agyDir: missingAgy,
      launch: async () => ({
        script: 'exec agy "$@"',
        args: ["agy", "--model", "gemini-4-carbon", "--dangerously-skip-permissions"],
      }),
    });
    expect(starts[3].opts.run.args).toEqual(["agy", "--model", "gemini-4-carbon", "--dangerously-skip-permissions"]);
    expect(existsSync(missingAgy)).toBe(false);

    // Explicit Claude model ("opus") switches to Claude even when agy is installed
    isRunning = false;
    setCoordinatorMeta(expectedName, { workspace: ws, channelId: ch.id, model: "opus", updatedAt: 9500 }, chFile);
    const r4 = await wakeCoordinator(ws, ch.id, deps);
    expect(r4).toEqual({ name: expectedName, woke: true, model: "opus" });
    expect(launches[3]).toEqual({ kind: "claude", model: "opus" });
    expect(starts[4].opts.kind).toBe("claude");
    expect(starts[4].opts.run.args).toEqual(["claude", "--mcp-config", "/m.json", "--model", "opus", "--dangerously-skip-permissions"]);
  });

  test("setCoordinatorModel validates model id, updates meta, kills idle coordinator, and leaves working/waiting untouched", async () => {
    const root = makeTemp();
    const ws = join(root, "repo");
    const chFile = join(root, "channels.json");
    mkdirSync(ws, { recursive: true });
    const name = coordinatorName(ws, GENERAL_CHANNEL_ID);

    await expectHttpStatus(() => setCoordinatorModel(ws, GENERAL_CHANNEL_ID, "--bad-flag", { channelsFile: chFile }), 400);
    await expectHttpStatus(() => setCoordinatorModel(ws, GENERAL_CHANNEL_ID, "bad model!", { channelsFile: chFile }), 400);
    await expectHttpStatus(() => setCoordinatorModel(ws, "ch_deadbeef", "opus", { channelsFile: chFile }), 404);

    let coordState: Session["state"] = "done";
    let coordRunning = true;
    const killed: string[] = [];
    const deps = {
      channelsFile: chFile,
      now: () => 9000,
      listSessions: async () =>
        coordRunning
          ? [
              makeSession({
                name,
                dir: join(root, "blimp", "coordinators", workspaceHash(ws), GENERAL_CHANNEL_ID),
                state: coordState,
                coordinator: { workspace: ws, channelId: GENERAL_CHANNEL_ID },
              }),
            ]
          : [],
      kill: async (n: string) => {
        killed.push(n);
        coordRunning = false;
      },
    };

    // Idle coordinator ("done") IS killed so next wake picks up "opus"
    expect(await setCoordinatorModel(ws, GENERAL_CHANNEL_ID, "opus", deps)).toEqual({ model: "opus" });
    expect(readChannels(chFile).coordinators?.[name]?.model).toBe("opus");
    expect(killed).toEqual([name]);
    expect(coordRunning).toBe(false);

    // Working coordinator is NOT killed
    coordRunning = true;
    coordState = "working";
    expect(await setCoordinatorModel(ws, GENERAL_CHANNEL_ID, "sonnet", deps)).toEqual({ model: "sonnet" });
    expect(readChannels(chFile).coordinators?.[name]?.model).toBe("sonnet");
    expect(killed).toEqual([name]);

    // Waiting coordinator is NOT killed, and empty string clears model
    coordState = "waiting";
    expect(await setCoordinatorModel(ws, GENERAL_CHANNEL_ID, "", deps)).toEqual({});
    expect(readChannels(chFile).coordinators?.[name]?.model).toBeUndefined();
    expect(killed).toEqual([name]);

    // Idle coordinator killed on setting and clearing with undefined/null
    coordState = "done";
    await setCoordinatorModel(ws, GENERAL_CHANNEL_ID, "haiku", deps);
    expect(killed).toEqual([name, name]);
    coordRunning = true;
    await setCoordinatorModel(ws, GENERAL_CHANNEL_ID, null, deps);
    expect(readChannels(chFile).coordinators?.[name]?.model).toBeUndefined();
    expect(killed).toEqual([name, name, name]);
  });

  test("killChannelCoordinator kills only when running", async () => {
    const root = makeTemp();
    const ws = join(root, "repo");
    mkdirSync(ws, { recursive: true });
    const name = coordinatorName(ws, GENERAL_CHANNEL_ID);

    let running = false;
    const killed: string[] = [];
    expect(await killChannelCoordinator(ws, GENERAL_CHANNEL_ID, { running: async () => running, kill: async (n) => void killed.push(n) })).toBe(false);
    expect(killed).toEqual([]);

    running = true;
    expect(await killChannelCoordinator(ws, GENERAL_CHANNEL_ID, { running: async () => running, kill: async (n) => void killed.push(n) })).toBe(true);
    expect(killed).toEqual([name]);
  });
});

describe("coordinatorSleepTick", () => {
  test("sleeps only done coordinators idle >=30m and preserves working, waiting, recent, and regular sessions", async () => {
    const now = 2_000_000_000_000;
    const oldSec = Math.floor((now - COORDINATOR_IDLE_MS - 60_000) / 1000);
    const recentSec = Math.floor((now - 5 * 60_000) / 1000);
    const sessions: Session[] = [
      makeSession({
        name: "coord-111111111111-general",
        state: "done",
        created: oldSec,
        updatedAt: now - COORDINATOR_IDLE_MS,
        stateSince: now - COORDINATOR_IDLE_MS,
        coordinator: { workspace: "/u/a", channelId: "general" },
      }),
      makeSession({
        name: "coord-222222222222-general",
        state: "working",
        created: oldSec,
        updatedAt: now - COORDINATOR_IDLE_MS - 60_000,
        stateSince: now - COORDINATOR_IDLE_MS - 60_000,
        coordinator: { workspace: "/u/b", channelId: "general" },
      }),
      makeSession({
        name: "coord-333333333333-general",
        state: "waiting",
        created: oldSec,
        updatedAt: now - COORDINATOR_IDLE_MS - 60_000,
        stateSince: now - COORDINATOR_IDLE_MS - 60_000,
        coordinator: { workspace: "/u/c", channelId: "general" },
      }),
      makeSession({
        name: "coord-444444444444-general",
        state: "done",
        created: recentSec,
        updatedAt: now - COORDINATOR_IDLE_MS + 1000,
        stateSince: now - COORDINATOR_IDLE_MS + 1000,
        coordinator: { workspace: "/u/d", channelId: "general" },
      }),
      makeSession({
        name: "regular-session",
        state: "done",
        created: oldSec,
        updatedAt: now - COORDINATOR_IDLE_MS - 120_000,
        stateSince: now - COORDINATOR_IDLE_MS - 120_000,
      }),
    ];

    const killed: string[] = [];
    const slept = await coordinatorSleepTick({
      sessions: async () => sessions,
      kill: async (name) => void killed.push(name),
      now: () => now,
    });

    expect(slept).toEqual(["coord-111111111111-general"]);
    expect(killed).toEqual(["coord-111111111111-general"]);
  });
});

describe("readCoordinatorMessages", () => {
  test("returns [] when no transcript exists and reads newest JSONL transcript read-only", async () => {
    const root = makeTemp();
    const ws = join(root, "repo");
    const blimp = join(root, "blimp");
    const claude = join(root, "claude");
    mkdirSync(ws, { recursive: true });

    expect(await readCoordinatorMessages(ws, GENERAL_CHANNEL_ID, { blimpDir: blimp, claudeDir: claude })).toEqual([]);

    const cDir = coordinatorDir(ws, GENERAL_CHANNEL_ID, blimp);
    mkdirSync(cDir, { recursive: true });
    const proj = join(claude, "projects", projectFolderName(realDir(cDir)));
    mkdirSync(proj, { recursive: true });

    const oldFile = join(proj, "11111111-1111-4111-8111-111111111111.jsonl");
    const newFile = join(proj, "22222222-2222-4222-8222-222222222222.jsonl");
    writeFileSync(
      oldFile,
      JSON.stringify({ type: "user", uuid: "u0", timestamp: "2026-12-13T01:00:00.000Z", message: { role: "user", content: "Old msg" } }) + "\n",
    );
    writeFileSync(
      newFile,
      [
        JSON.stringify({ type: "user", uuid: "u1", timestamp: "2026-12-13T02:00:00.000Z", message: { role: "user", content: "Summarize #general" } }),
        JSON.stringify({ type: "assistant", uuid: "a1", timestamp: "2026-12-13T02:00:05.000Z", message: { role: "assistant", model: "claude-opus-4-7", content: [{ type: "text", text: "Two threads are running." }] } }),
      ].join("\n") + "\n",
    );
    utimesSync(oldFile, 1000, 1000);
    utimesSync(newFile, 2000, 2000);

    const msgs = await readCoordinatorMessages(ws, GENERAL_CHANNEL_ID, { blimpDir: blimp, claudeDir: claude });
    expect(msgs.map((m) => [m.role, "text" in m ? m.text : undefined])).toEqual([
      ["user", "Summarize #general"],
      ["assistant", "Two threads are running."],
    ]);
    expect(await readCoordinatorMessages(ws, GENERAL_CHANNEL_ID, { blimpDir: blimp, claudeDir: claude, limit: 1 })).toHaveLength(1);
    expect(await readCoordinatorMessages(ws, GENERAL_CHANNEL_ID, { blimpDir: blimp, claudeDir: claude, limit: Number.NaN })).toHaveLength(2);
    expect(typeof startCoordinators).toBe("function");
  });

  test("reads Antigravity transcript and picks newer between Antigravity and Claude (ties go to Antigravity)", async () => {
    const root = makeTemp();
    const ws = join(root, "repo");
    const blimp = join(root, "blimp");
    const claude = join(root, "claude");
    const agy = join(root, "antigravity");
    mkdirSync(ws, { recursive: true });
    mkdirSync(agy, { recursive: true });

    const cDir = coordinatorDir(ws, GENERAL_CHANNEL_ID, blimp);
    mkdirSync(cDir, { recursive: true });

    const agySid = "99999999-9999-4999-8999-999999999999";
    const db = new Database(join(agy, "conversation_summaries.db"));
    db.exec(
      "CREATE TABLE conversation_summaries (conversation_id TEXT PRIMARY KEY, title TEXT, preview TEXT, workspace_uris TEXT, status TEXT, last_modified_time TEXT, parent_conversation_id TEXT DEFAULT '', nesting_depth INTEGER DEFAULT 0, killed INTEGER DEFAULT 0)",
    );
    db.prepare(
      "INSERT INTO conversation_summaries (conversation_id, title, preview, workspace_uris, status, last_modified_time) VALUES (?, 'Coord', 'Hi', ?, 'CASCADE_RUN_STATUS_IDLE', '2026-12-13 12:00:00.000+00:00')",
    ).run(agySid, JSON.stringify([`file://${realDir(cDir)}`]));
    db.close();

    const agyLogDir = join(agy, "brain", agySid, ".system_generated", "logs");
    mkdirSync(agyLogDir, { recursive: true });
    const agyFile = join(agyLogDir, "transcript_full.jsonl");
    writeFileSync(
      agyFile,
      [
        JSON.stringify({ step_index: 0, source: "USER_EXPLICIT", type: "USER_INPUT", status: "DONE", created_at: "2026-12-13T12:00:00Z", content: "<USER_REQUEST>\nCheck neon\n</USER_REQUEST>" }),
        JSON.stringify({ step_index: 1, source: "MODEL", type: "PLANNER_RESPONSE", status: "DONE", created_at: "2026-12-13T12:00:05Z", model: "gemini-4-neon-high", content: "Neon checked." }),
      ].join("\n") + "\n",
    );

    // Antigravity only -> reads Antigravity transcript via newAgyScan
    const agyOnly = await readCoordinatorMessages(ws, GENERAL_CHANNEL_ID, { blimpDir: blimp, claudeDir: claude, agyDir: agy });
    expect(agyOnly.map((m) => [m.role, "text" in m ? m.text : undefined])).toEqual([
      ["user", "Check neon"],
      ["assistant", "Neon checked."],
    ]);

    // Add a Claude transcript with newer mtime -> picks Claude
    const proj = join(claude, "projects", projectFolderName(realDir(cDir)));
    mkdirSync(proj, { recursive: true });
    const claudeFile = join(proj, "33333333-3333-4333-8333-333333333333.jsonl");
    writeFileSync(
      claudeFile,
      [
        JSON.stringify({ type: "user", uuid: "cu1", timestamp: "2026-12-13T13:00:00.000Z", message: { role: "user", content: "Check claude" } }),
        JSON.stringify({ type: "assistant", uuid: "ca1", timestamp: "2026-12-13T13:00:05.000Z", message: { role: "assistant", model: "claude-opus-4-7", content: [{ type: "text", text: "Claude checked." }] } }),
      ].join("\n") + "\n",
    );
    utimesSync(agyFile, 1000, 1000);
    utimesSync(claudeFile, 2000, 2000);

    const claudeNewer = await readCoordinatorMessages(ws, GENERAL_CHANNEL_ID, { blimpDir: blimp, claudeDir: claude, agyDir: agy });
    expect(claudeNewer.map((m) => [m.role, "text" in m ? m.text : undefined])).toEqual([
      ["user", "Check claude"],
      ["assistant", "Claude checked."],
    ]);

    // Equal mtime -> tie goes to Antigravity
    utimesSync(agyFile, 2000, 2000);
    const tie = await readCoordinatorMessages(ws, GENERAL_CHANNEL_ID, { blimpDir: blimp, claudeDir: claude, agyDir: agy });
    expect(tie.map((m) => [m.role, "text" in m ? m.text : undefined])).toEqual([
      ["user", "Check neon"],
      ["assistant", "Neon checked."],
    ]);

    // Antigravity newer -> picks Antigravity
    utimesSync(agyFile, 3000, 3000);
    const agyNewer = await readCoordinatorMessages(ws, GENERAL_CHANNEL_ID, { blimpDir: blimp, claudeDir: claude, agyDir: agy });
    expect(agyNewer.map((m) => [m.role, "text" in m ? m.text : undefined])).toEqual([
      ["user", "Check neon"],
      ["assistant", "Neon checked."],
    ]);
  });
});

describe("buildChannelSnapshot, coordinatorSnapshotTick, and hook snapshot injection", () => {
  test("buildChannelSnapshot formats active + up to 5 archived threads, preserves hash across ticks, and changes on thread state change", () => {
    const t0 = 1_800_000_000_000;
    const ws = "/u/repo";
    const sLive = makeSession({
      name: "repo-120000",
      dir: ws,
      channelId: "ch_aaaa1111",
      title: "Fix auth",
      state: "working",
      updatedAt: t0 - 60_000,
      work: { root: ws, branch: "fix-auth", prs: [{ number: 42, state: "OPEN", checks: "pass", review: "approved" }] },
    });
    const sOtherCh = makeSession({ name: "repo-other", dir: ws, channelId: "general", title: "Other" });
    const sCoord = makeSession({
      name: coordinatorName(ws, "ch_aaaa1111"),
      dir: "/u/.blimp/coordinators/x/ch_aaaa1111",
      coordinator: { workspace: ws, channelId: "ch_aaaa1111" },
      title: "Coord itself",
    });

    const convs: Conversation[] = Array.from({ length: 7 }, (_, i) =>
      makeConv({
        sessionId: `0000000${i}-0000-0000-0000-000000000000`,
        title: `Archived ${i}`,
        channelId: "ch_aaaa1111",
        updatedAt: t0 - (10 - i) * 60_000,
      }),
    );

    const snap1 = buildChannelSnapshot(ws, "ch_aaaa1111", "bugs", [sLive, sOtherCh, sCoord], convs, t0);
    expect(snap1.text).toContain("#bugs");
    expect(snap1.text).toContain("^repo-120000");
    expect(snap1.text).toContain("Fix auth");
    expect(snap1.text).toContain("PR #42");
    expect(snap1.text).not.toContain("repo-other");
    expect(snap1.text).not.toContain("Coord itself");
    // Up to 5 newest archived threads
    expect(snap1.text).toContain("Archived 6");
    expect(snap1.text).toContain("Archived 2");
    expect(snap1.text).not.toContain("Archived 0");
    expect(snap1.text).not.toContain("Archived 1");

    // Advancing time without state change keeps hash identical
    const snapLater = buildChannelSnapshot(ws, "ch_aaaa1111", "bugs", [sLive, sOtherCh, sCoord], convs, t0 + 45_000);
    expect(snapLater.hash).toBe(snap1.hash);

    // Changing thread state produces a new hash
    const snapDone = buildChannelSnapshot(ws, "ch_aaaa1111", "bugs", [{ ...sLive, state: "done" }, sOtherCh, sCoord], convs, t0 + 50_000);
    expect(snapDone.hash).not.toBe(snap1.hash);
    expect(snapDone.text).toContain("idle");

    // Long snapshot truncates surrogate-safely without splitting emoji pairs
    const manySessions = Array.from({ length: 15 }, (_, i) =>
      makeSession({
        name: `repo-s${i}`,
        dir: ws,
        channelId: "ch_aaaa1111",
        title: "🚀".repeat(30) + ` task ${i}`,
        note: { status: "progress", text: "✨".repeat(40), at: t0 },
        updatedAt: t0 - i * 1000,
      }),
    );
    const snapLong = buildChannelSnapshot(ws, "ch_aaaa1111", "bugs", manySessions, [], t0);
    expect(Array.from(snapLong.text).length).toBeLessThanOrEqual(2000);
    expect(() => JSON.stringify(snapLong.text)).not.toThrow();
    expect(/[\ud800-\udbff]$/.test(snapLong.text.slice(0, -1))).toBe(false);
  });

  test("coordinatorSnapshotTick + writeHookStatus emit additionalContext on change, skip identical hash, and re-emit on change", async () => {
    const root = makeTemp();
    const ws = join(root, "repo");
    const blimp = join(root, "blimp");
    const statusDir = join(blimp, "status");
    const chFile = join(blimp, "channels.json");
    const snapFile = channelSnapshotsFile(blimp);
    const cfgFile = join(blimp, "config.json");
    const noteFile = join(blimp, "auth-success.json");
    mkdirSync(ws, { recursive: true });
    mkdirSync(blimp, { recursive: true });
    // Even with siblings turned off, coordinator snapshots still work
    writeFileSync(cfgFile, JSON.stringify({ siblings: false }));

    const bugs = createChannel(ws, "bugs", chFile, 1000);
    const coord = coordinatorName(ws, bugs.id);
    setCoordinatorMeta(coord, { workspace: ws, channelId: bugs.id, updatedAt: 1000 }, chFile);

    const t0 = 1_800_000_000_000;
    setSystemTime(new Date(t0));

    let threadState: Session["state"] = "working";
    await coordinatorSnapshotTick({
      channelsFile: chFile,
      snapshotsFile: snapFile,
      now: () => t0,
      sessions: async () => [
        makeSession({ name: coord, dir: coordinatorDir(ws, bugs.id, blimp), coordinator: { workspace: ws, channelId: bugs.id } }),
        makeSession({ name: "worker-a", dir: ws, channelId: bugs.id, title: "Fix bug", state: threadState, updatedAt: t0 - 10_000 }),
      ],
      conversations: () => [],
    });

    expect(statSync(snapFile).mode & 0o777).toBe(0o600);
    const loaded = readChannelSnapshots(snapFile);
    expect(loaded.byCoordinator[coord]?.text).toContain("worker-a");

    const hookArgs = (ev: object) =>
      [
        JSON.stringify({ session_id: "coord-conv-1", ...ev }),
        coord,
        statusDir,
        false,
        noteFile,
        undefined,
        undefined,
        join(blimp, "whiteboard.json"),
        cfgFile,
        join(blimp, "pings.json"),
        join(blimp, "siblings.log"),
        snapFile,
      ] as const;

    // Subagent prompt (agent_id present) skips coordinator snapshot injection and leaves pending snapshot for main thread
    const subOut = writeHookStatus(...hookArgs({ hook_event_name: "UserPromptSubmit", agent_id: "subagent-1" }));
    expect(subOut).toBeUndefined();

    // First main-thread prompt emits additionalContext
    const out1 = writeHookStatus(...hookArgs({ hook_event_name: "UserPromptSubmit" }));
    expect(out1).toBeDefined();
    expect(JSON.parse(out1!).hookSpecificOutput).toMatchObject({
      hookEventName: "UserPromptSubmit",
      additionalContext: expect.stringContaining("worker-a"),
    });
    expect(JSON.parse(readFileSync(join(statusDir, `${coord}.json`), "utf8")).channelSnapshotHash).toBe(loaded.byCoordinator[coord].hash);

    // Intermediate PostToolUse & Stop preserve channelSnapshotHash; second prompt with same hash emits nothing
    writeHookStatus(...hookArgs({ hook_event_name: "PostToolUse", tool_name: "Read" }));
    writeHookStatus(...hookArgs({ hook_event_name: "Stop" }));
    const out2 = writeHookStatus(...hookArgs({ hook_event_name: "UserPromptSubmit" }));
    expect(out2).toBeUndefined();

    // Thread state changes -> snapshot updates -> third prompt re-emits
    threadState = "waiting";
    await coordinatorSnapshotTick({
      channelsFile: chFile,
      snapshotsFile: snapFile,
      now: () => t0 + 15_000,
      sessions: async () => [
        makeSession({ name: coord, dir: coordinatorDir(ws, bugs.id, blimp), coordinator: { workspace: ws, channelId: bugs.id } }),
        makeSession({ name: "worker-a", dir: ws, channelId: bugs.id, title: "Fix bug", state: threadState, updatedAt: t0 + 10_000 }),
      ],
      conversations: () => [],
    });
    setSystemTime(new Date(t0 + 20_000));
    const out3 = writeHookStatus(...hookArgs({ hook_event_name: "UserPromptSubmit" }));
    expect(out3).toBeDefined();
    expect(JSON.parse(out3!).hookSpecificOutput.additionalContext).toContain("needs you");

    // Stale snapshot (> CHANNEL_SNAPSHOT_STALE_MS) does not emit even if hash changed
    setSystemTime(new Date(t0 + 15_000 + CHANNEL_SNAPSHOT_STALE_MS + 1000));
    writeFileSync(
      snapFile,
      JSON.stringify({
        updatedAt: t0 + 15_000,
        byCoordinator: { [coord]: { hash: "new-stale-hash", text: "stale", updatedAt: t0 + 15_000 } },
      }),
    );
    expect(writeHookStatus(...hookArgs({ hook_event_name: "UserPromptSubmit" }))).toBeUndefined();

    // New conversation session_id resets channelSnapshotHash and injects fresh snapshot
    await coordinatorSnapshotTick({
      channelsFile: chFile,
      snapshotsFile: snapFile,
      now: () => t0 + 15_000 + CHANNEL_SNAPSHOT_STALE_MS + 1000,
      sessions: async () => [
        makeSession({ name: coord, dir: coordinatorDir(ws, bugs.id, blimp), coordinator: { workspace: ws, channelId: bugs.id } }),
        makeSession({ name: "worker-a", dir: ws, channelId: bugs.id, title: "Fix bug", state: threadState, updatedAt: t0 + 10_000 }),
      ],
      conversations: () => [],
    });
    const outNewConv = writeHookStatus(
      JSON.stringify({ session_id: "coord-conv-2", hook_event_name: "UserPromptSubmit" }),
      coord,
      statusDir,
      false,
      noteFile,
      undefined,
      undefined,
      join(blimp, "whiteboard.json"),
      cfgFile,
      join(blimp, "pings.json"),
      join(blimp, "siblings.log"),
      snapFile,
    );
    expect(outNewConv).toBeDefined();
    expect(JSON.parse(outNewConv!).hookSpecificOutput.additionalContext).toContain("worker-a");

    // When no coordinators are running, coordinatorSnapshotTick clears active entries
    await coordinatorSnapshotTick({
      channelsFile: chFile,
      snapshotsFile: snapFile,
      now: () => t0 + 15_000 + CHANNEL_SNAPSHOT_STALE_MS + 2000,
      sessions: async () => [],
      conversations: () => [],
    });
    expect(readChannelSnapshots(snapFile).byCoordinator).toEqual({});
  });

  test("writeHookStatus injects private voice/anchor.txt only for coordinator main turns after tool use or every N turns", () => {
    const root = makeTemp();
    const ws = join(root, "repo");
    const blimp = join(root, "blimp");
    const statusDir = join(blimp, "status");
    const cfgFile = join(blimp, "config.json");
    const noteFile = join(blimp, "auth-success.json");
    const snapFile = channelSnapshotsFile(blimp);
    const anchorFile = coordinatorVoiceAnchorFile(blimp);
    mkdirSync(ws, { recursive: true });
    mkdirSync(join(blimp, "voice"), { recursive: true, mode: 0o700 });
    writeFileSync(cfgFile, JSON.stringify({ siblings: false }));
    writeFileSync(anchorFile, "[blimp: coordinator-voice]\nKeep top-level channel tone casual and direct.\n");

    const coord = coordinatorName(ws, GENERAL_CHANNEL_ID);
    const runHook = (session: string, ev: object, convId = "conv-voice-1") =>
      writeHookStatus(
        JSON.stringify({ session_id: convId, ...ev }),
        session,
        statusDir,
        false,
        noteFile,
        undefined,
        undefined,
        join(blimp, "whiteboard.json"),
        cfgFile,
        join(blimp, "pings.json"),
        join(blimp, "siblings.log"),
        snapFile,
        anchorFile,
      );

    // Individual thread sessions never receive the coordinator voice anchor (even after tool calls)
    expect(runHook("blimp-123456", { hook_event_name: "UserPromptSubmit" })).toBeUndefined();
    expect(runHook("blimp-123456", { hook_event_name: "PostToolUse", tool_name: "Read" })).toBeUndefined();
    expect(runHook("blimp-123456", { hook_event_name: "UserPromptSubmit" })).toBeUndefined();
    expect(runHook("assistant", { hook_event_name: "UserPromptSubmit" })).toBeUndefined();

    // Coordinator subagent never receives the voice anchor or flips tool-dirty state
    expect(runHook(coord, { hook_event_name: "UserPromptSubmit", agent_id: "sub-1" })).toBeUndefined();
    expect(runHook(coord, { hook_event_name: "PostToolUse", tool_name: "Read", agent_id: "sub-1" })).toBeUndefined();

    // Turn 1 of a fresh coordinator conversation skips anchor (blimp.md just loaded)
    expect(runHook(coord, { hook_event_name: "UserPromptSubmit" })).toBeUndefined();

    // Tool use during Turn 1 triggers immediate anchor injection on Turn 2
    expect(runHook(coord, { hook_event_name: "PostToolUse", tool_name: "Read" })).toBeUndefined();
    const afterTool = runHook(coord, { hook_event_name: "UserPromptSubmit" });
    expect(afterTool).toBeDefined();
    expect(JSON.parse(afterTool!).hookSpecificOutput).toEqual({
      hookEventName: "UserPromptSubmit",
      additionalContext: "[blimp: coordinator-voice]\nKeep top-level channel tone casual and direct.",
    });

    // Without tool calls, next (VOICE_ANCHOR_EVERY_TURNS - 1) pure-chat turns skip anchor, then periodic turn injects
    for (let i = 1; i < VOICE_ANCHOR_EVERY_TURNS; i++) {
      expect(runHook(coord, { hook_event_name: "UserPromptSubmit" })).toBeUndefined();
    }
    const periodic = runHook(coord, { hook_event_name: "UserPromptSubmit" });
    expect(periodic).toBeDefined();
    expect(JSON.parse(periodic!).hookSpecificOutput.additionalContext).toContain("[blimp: coordinator-voice]");

    // Non-UserPromptSubmit events do not emit the anchor
    expect(runHook(coord, { hook_event_name: "Stop" })).toBeUndefined();

    // New conversation resets counter cleanly (Turn 1 skips again)
    expect(runHook(coord, { hook_event_name: "UserPromptSubmit" }, "conv-voice-2")).toBeUndefined();

    // Oversized anchor is bounded-read and clipped safely at 600 chars
    writeFileSync(anchorFile, "a".repeat(900));
    expect(readCoordinatorVoiceAnchor(anchorFile)?.length).toBe(600);
  });
});

describe("channels.ts coordinator metadata & listSessions exclusion", () => {
  test("setCoordinatorMeta, removeCoordinatorMeta, deleteChannel cleanup, and prototype pollution safety", () => {
    const root = makeTemp();
    const ws = join(root, "repo");
    const chFile = join(root, "channels.json");
    mkdirSync(ws, { recursive: true });

    const bugs = createChannel(ws, "bugs", chFile, 1000);
    const coordBugs = coordinatorName(ws, bugs.id);
    const coordGen = coordinatorName(ws, GENERAL_CHANNEL_ID);

    setCoordinatorMeta(coordBugs, { workspace: ws, channelId: bugs.id, model: "opus", updatedAt: 1500 }, chFile);
    setCoordinatorMeta(coordGen, { workspace: ws, channelId: GENERAL_CHANNEL_ID, updatedAt: 1600 }, chFile);

    expect(readChannels(chFile).coordinators).toEqual({
      [coordBugs]: { workspace: ws, channelId: bugs.id, model: "opus", updatedAt: 1500 },
      [coordGen]: { workspace: ws, channelId: GENERAL_CHANNEL_ID, updatedAt: 1600 },
    });

    // deleteChannel removes matching (ws, channelId) coordinator meta, preserves general's
    deleteChannel(ws, bugs.id, chFile);
    expect(readChannels(chFile).coordinators).toEqual({
      [coordGen]: { workspace: ws, channelId: GENERAL_CHANNEL_ID, updatedAt: 1600 },
    });

    expect(removeCoordinatorMeta(coordGen, chFile)).toBe(true);
    expect(removeCoordinatorMeta(coordGen, chFile)).toBe(false);
    expect(readChannels(chFile).coordinators).toBeUndefined();

    // Corrupt / prototype-polluting coordinator keys are skipped
    writeFileSync(
      chFile,
      JSON.stringify({
        workspaces: {},
        bindings: {},
        coordinators: {
          __proto__: { workspace: ws, channelId: "general", updatedAt: 1 },
          constructor: { workspace: ws, channelId: "general", updatedAt: 1 },
          prototype: { workspace: ws, channelId: "general", updatedAt: 1 },
          "not-coord": { workspace: ws, channelId: "general", updatedAt: 1 },
          [coordGen]: { workspace: ws, channelId: "general", model: "sonnet", updatedAt: 2000 },
        },
      }),
    );
    const store = readChannels(chFile);
    expect(Object.hasOwn(store.coordinators ?? {}, "__proto__")).toBe(false);
    expect(Object.hasOwn(store.coordinators ?? {}, "constructor")).toBe(false);
    expect(Object.hasOwn(store.coordinators ?? {}, "prototype")).toBe(false);
    expect(Object.keys(store.coordinators ?? {})).toEqual([coordGen]);
  });

  test("listSessions tags session.coordinator and never promotes coordinator sessions into thread bindings", () => {
    const root = makeTemp();
    const ws = join(root, "repo");
    const claude = join(root, "claude");
    const blimp = join(root, "blimp");
    const chFile = join(blimp, "channels.json");
    mkdirSync(ws, { recursive: true });
    mkdirSync(join(claude, "sessions"), { recursive: true });
    mkdirSync(join(blimp, "status"), { recursive: true });

    const bugs = createChannel(ws, "bugs", chFile, 1000);
    const coord = coordinatorName(ws, bugs.id);
    const coordFolder = coordinatorDir(ws, bugs.id, blimp);
    mkdirSync(coordFolder, { recursive: true });
    setCoordinatorMeta(coord, { workspace: ws, channelId: bugs.id, updatedAt: 1100 }, chFile);

    // Even if a stale name:<coord> binding existed, listSessions must never promote it to sessionId or assign channelId
    const coordSid = "77777777-7777-4777-8777-777777777777";
    const threadSid = "88888888-8888-4888-8888-888888888888";
    bindThreadChannel(ws, `name:${coord}`, bugs.id, {}, chFile, 1150);
    bindThreadChannel(ws, `name:normal-sess`, bugs.id, {}, chFile, 1200);

    writeFileSync(join(claude, "sessions", "201.json"), JSON.stringify({ sessionId: coordSid, cwd: coordFolder, status: "idle" }));
    writeFileSync(join(claude, "sessions", "202.json"), JSON.stringify({ sessionId: threadSid, cwd: ws, status: "busy" }));

    const zmxOut = [
      `  name=${coord}\tpid=201\tclients=0\tcreated=5\tcwd=${coordFolder}\tcmd=claude`,
      `  name=normal-sess\tpid=202\tclients=0\tcreated=6\tcwd=${ws}\tcmd=claude`,
    ].join("\n");

    const rows = listSessions(
      claude,
      zmxOut,
      join(blimp, "status"),
      join(blimp, "no-memo.json"),
      {},
      { since: 0, seen: {} },
      {},
      false,
      false,
      {},
      {},
      join(root, "no-agy"),
      join(blimp, "no-conv.json"),
      join(blimp, "no-markers.json"),
      join(blimp, "no-kinds.json"),
      {},
      join(blimp, "no-threads.json"),
      join(root, "no-codex"),
      chFile,
    );

    const byName = Object.fromEntries(rows.map((r) => [r.name, r]));
    expect(byName[coord].coordinator).toEqual({ workspace: ws, channelId: bugs.id });
    expect(byName[coord].channelId).toBeUndefined();
    expect(byName[coord].pinned).toBeUndefined();

    expect(byName["normal-sess"].coordinator).toBeUndefined();
    expect(byName["normal-sess"].channelId).toBe(bugs.id);

    const afterStore = readChannels(chFile);
    expect(afterStore.bindings[coordSid]).toBeUndefined();
    expect(afterStore.bindings[threadSid]?.channelId).toBe(bugs.id);

    // Fallback when CoordinatorMeta is removed: parseCoordinatorName still tags coordinator and skips bindings
    removeCoordinatorMeta(coord, chFile);
    const fallbackRows = listSessions(
      claude,
      `  name=${coord}\tpid=201\tclients=0\tcreated=5\tcwd=${coordFolder}\tcmd=claude`,
      join(blimp, "status"),
      join(blimp, "no-memo.json"),
      {},
      { since: 0, seen: {} },
      {},
      false,
      false,
      {},
      {},
      join(root, "no-agy"),
      join(blimp, "no-conv.json"),
      join(blimp, "no-markers.json"),
      join(blimp, "no-kinds.json"),
      {},
      join(blimp, "no-threads.json"),
      join(root, "no-codex"),
      chFile,
    );
    expect(fallbackRows[0].coordinator).toEqual({ workspace: ws, channelId: bugs.id });
    expect(fallbackRows[0].channelId).toBeUndefined();
  });
});
