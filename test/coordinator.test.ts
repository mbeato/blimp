import { afterEach, describe, expect, setSystemTime, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { SECRET_FILES, SEND_TOOLS } from "../src/assistant";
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
  buildChannelSnapshot,
  channelSnapshotsFile,
  coordinatorBlimpMd,
  coordinatorDir,
  coordinatorName,
  coordinatorSettings,
  coordinatorSleepTick,
  coordinatorSnapshotTick,
  coordinatorsRoot,
  killChannelCoordinator,
  parseCoordinatorName,
  readChannelSnapshots,
  readCoordinatorMessages,
  setCoordinatorModel,
  startCoordinators,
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
  test("writes blimp.md, settings.json with exact allow/ask/deny rules, and CLAUDE.md only once", () => {
    const root = makeTemp();
    const ws = join(root, "repo");
    const bDir = join(root, "blimp");
    const cDir = join(bDir, "coordinators", workspaceHash(ws), "ch_1234abcd");
    mkdirSync(ws, { recursive: true });

    const s = coordinatorSettings("/opt/blimpd", ws);
    expect(s.permissions.defaultMode).toBe("default");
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
    for (const sub of [
      "start:*",
      "send:*",
      "answer:*",
      "schedule add*",
      "schedule run*",
      "schedule pause*",
      "schedule resume*",
      "schedule delete*",
    ]) {
      expect(s.permissions.ask).toContain(`Bash(blimpd ${sub})`);
      expect(s.permissions.ask).toContain(`Bash(/opt/blimpd ${sub})`);
    }
    for (const tool of ["Edit", "Write", "NotebookEdit", ...SEND_TOOLS]) {
      expect(s.permissions.ask).toContain(tool);
    }
    const homes = [...new Set([homedir(), realDir(homedir())])];
    const coordsRoot = realDir(coordinatorsRoot());
    for (const rule of SECRET_FILES) {
      const rel = rule.match(/^Read\(~\/(.*)\)$/)![1];
      for (const tool of ["Read", "Grep", "Glob"]) {
        expect(s.permissions.deny).toContain(`${tool}(~/${rel})`);
        for (const h of homes) {
          expect(s.permissions.deny).toContain(h === "/" ? `${tool}(//${rel})` : `${tool}(/${h}/${rel})`);
        }
      }
    }
    for (const tool of ["Read", "Grep", "Glob"]) {
      expect(s.permissions.deny).toContain(`${tool}(~/.blimp/coordinators/**)`);
      expect(s.permissions.deny).toContain(`${tool}(/${coordsRoot}/**)`);
    }
    expect(s.permissions.allow.filter((r) => s.permissions.ask.includes(r))).toEqual([]);
    expect(s.permissions.deny.filter((r) => s.permissions.allow.includes(r) || s.permissions.ask.includes(r))).toEqual([]);

    writeCoordinatorFiles(cDir, ws, "ch_1234abcd", "backend", ["/opt/blimpd"]);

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
    expect(statSync(cDir).mode & 0o777).toBe(0o700);
    expect(statSync(join(cDir, "blimp.md")).mode & 0o777).toBe(0o600);
    expect(statSync(join(cDir, ".claude", "settings.json")).mode & 0o777).toBe(0o600);
    expect(JSON.parse(readFileSync(join(cDir, ".claude", "settings.json"), "utf8"))).toEqual(s);
    expect(readFileSync(join(cDir, "CLAUDE.md"), "utf8")).toStartWith("@blimp.md\n");

    // Second call refreshes blimp.md + settings.json but preserves user edits to CLAUDE.md
    writeFileSync(join(cDir, "CLAUDE.md"), "@blimp.md\nCustom channel note\n");
    writeFileSync(join(cDir, "blimp.md"), "stale");
    writeCoordinatorFiles(cDir, ws, "ch_1234abcd", "api", ["/usr/bin/bun", "/src/main.ts"]);
    expect(readFileSync(join(cDir, "CLAUDE.md"), "utf8")).toBe("@blimp.md\nCustom channel note\n");
    expect(readFileSync(join(cDir, "blimp.md"), "utf8")).toContain("#api");
    expect(readFileSync(join(cDir, "blimp.md"), "utf8")).toContain("/usr/bin/bun /src/main.ts");
    expect(readdirSync(cDir).some((n) => n.includes(".tmp"))).toBe(false);
  });

  test("expands SECRET_FILES across symlinked home + Read/Grep/Glob and scopes custom blimpDir coordinatorsRoot", () => {
    const root = makeTemp();
    const realHome = join(root, "Users", "alice");
    const linkHome = join(root, "home-link");
    const customBlimp = join(root, "custom-blimp");
    mkdirSync(realHome, { recursive: true });
    symlinkSync(realHome, linkHome);

    // Opening $HOME itself as a workspace still keeps secrets and coordinators denied across Read/Grep/Glob
    const s = coordinatorSettings("/opt/blimpd", linkHome, customBlimp, linkHome);
    expect(s.permissions.allow).toContain(`Read(/${realHome}/**)`);
    expect(s.permissions.allow).toContain(`Grep(/${realHome}/**)`);
    expect(s.permissions.allow).toContain(`Glob(/${realHome}/**)`);
    expect(s.permissions.allow).not.toContain("Grep");
    expect(s.permissions.allow).not.toContain("Glob");

    for (const rule of SECRET_FILES) {
      const rel = rule.match(/^Read\(~\/(.*)\)$/)![1];
      for (const tool of ["Read", "Grep", "Glob"]) {
        expect(s.permissions.deny).toContain(`${tool}(~/${rel})`);
        expect(s.permissions.deny).toContain(`${tool}(/${linkHome}/${rel})`);
        expect(s.permissions.deny).toContain(`${tool}(/${realHome}/${rel})`);
      }
    }

    const customCoords = realDir(coordinatorsRoot(customBlimp));
    for (const tool of ["Read", "Grep", "Glob"]) {
      expect(s.permissions.deny).toContain(`${tool}(/${customCoords}/**)`);
    }

    // Deduplicates when home === realDir(home)
    const plain = coordinatorSettings("/opt/blimpd", realHome, customBlimp, realHome);
    expect(plain.permissions.deny.filter((r) => r === `Grep(/${realHome}/.ssh/**)`)).toHaveLength(1);

    // writeCoordinatorFiles forwards custom bDir into settings.json
    const cDir = coordinatorDir(realHome, "ch_1234abcd", customBlimp);
    writeCoordinatorFiles(cDir, realHome, "ch_1234abcd", "home", ["/opt/blimpd"], customBlimp);
    const disk = JSON.parse(readFileSync(join(cDir, ".claude", "settings.json"), "utf8"));
    expect(disk.permissions.deny).toContain(`Read(/${customCoords}/**)`);
    expect(disk.permissions.deny).toContain(`Grep(/${customCoords}/**)`);
    expect(disk.permissions.deny).toContain(`Glob(/${customCoords}/**)`);
  });
});

describe("wakeCoordinator, setCoordinatorModel, and killChannelCoordinator", () => {
  test("wakeCoordinator registers CoordinatorMeta, launches default mode with --continue/--model, serializes concurrent wakes, and skips when running", async () => {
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
    expect(starts[0].opts.run.args).toEqual(["claude", "--mcp-config", "/m.json", "--permission-mode", "default"]);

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
      "--permission-mode",
      "default",
      "--continue",
    ]);

    // Unknown channel throws 404
    await expectHttpStatus(() => wakeCoordinator(ws, "ch_00000000", baseDeps), 404);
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
