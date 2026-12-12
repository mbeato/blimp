import { describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { answerOnce } from "../src/answer";
import { HttpError } from "../src/files";
import { invalidateZmxListCache, zmxEnv, zmxOutput, zmxPath } from "../src/sessions";
import { findSession } from "../src/typing";

const until = async (ok: () => Promise<boolean> | boolean, what: string, ms = 5000) => {
  for (const end = Date.now() + ms; !(await ok()); await Bun.sleep(25)) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
  }
};

function agyTrustScreen(folder: string, cursor: "yes" | "no") {
  return [
    "Accessing workspace:",
    "",
    folder,
    "",
    "Do you trust the contents of this project?",
    "",
    "Antigravity CLI requires permission to read, edit, and execute files here.",
    "",
    `${cursor === "yes" ? ">" : " "} Yes, I trust this folder`,
    `${cursor === "no" ? ">" : " "} No, exit`,
    "",
    "  ↑/↓ Navigate · enter Confirm",
  ].join("\n");
}

function claudeTrustScreen(folder: string, cursor: "no" | "yes") {
  return [
    "─".repeat(80),
    " Accessing workspace:",
    "",
    ` ${folder}`,
    "",
    " Quick safety check: Is this a project you created or one you trust?",
    "",
    ` ${cursor === "no" ? "❯" : " "} No, exit`,
    ` ${cursor === "yes" ? "❯" : " "} Yes, I trust this folder`,
    "",
    " Enter to confirm · Esc to cancel",
  ].join("\n");
}

// Starts a zmx session whose PTY runs a tiny Bun responder that draws the initial screen (if any),
// logs every key written to it, and optionally redraws on Down arrow.
async function withFakeTrustSession(
  suffix: string,
  opts: {
    kind: "antigravity" | "claude";
    initialScreen?: string;
    downScreen?: string;
    trusted?: boolean;
  },
  run: (ctx: { name: string; work: string; keysFile: string; at: number }) => Promise<void>,
) {
  const zDir = mkdtempSync("/tmp/bz-ans-");
  chmodSync(zDir, 0o700);
  const root = realpathSync(mkdtempSync(join(tmpdir(), "blimp-answer-")));
  const blimp = join(root, "blimp");
  const claude = join(root, "claude");
  const agy = join(root, "antigravity");
  const work = join(root, "work");
  for (const d of [blimp, join(claude, "sessions"), agy, work]) mkdirSync(d, { recursive: true });
  const name = `blimpunit-ans-${suffix}-${process.pid}`;
  const keysFile = join(root, "keys.log");
  const scriptFile = join(root, "fake-pty.ts");
  writeFileSync(join(blimp, "session-kinds.json"), JSON.stringify({ [name]: opts.kind }));
  if (opts.kind === "antigravity") {
    writeFileSync(join(agy, "settings.json"), JSON.stringify({ trustedWorkspaces: opts.trusted ? [work] : [] }));
  }

  writeFileSync(
    scriptFile,
    `
import { appendFileSync } from "node:fs";
const initial = ${JSON.stringify(opts.initialScreen ?? "")};
const afterDown = ${JSON.stringify(opts.downScreen ?? "")};
const keysFile = ${JSON.stringify(keysFile)};
if (process.stdin.isTTY) process.stdin.setRawMode(true);
process.stdin.resume();
if (initial) process.stdout.write(initial + "\\n");
process.stdin.on("data", (buf) => {
  const s = buf.toString("utf8");
  appendFileSync(keysFile, s);
  if (afterDown && s.includes("\\x1b[B")) process.stdout.write("\\x1b[2J\\x1b[H" + afterDown + "\\n");
});
setInterval(() => {}, 60_000);
`,
  );

  const keys = ["ZMX_DIR", "BLIMPD_SOCKET", "CLAUDE_CONFIG_DIR", "ANTIGRAVITY_APP_DATA_DIR"] as const;
  const prev = Object.fromEntries(keys.map((k) => [k, process.env[k]]));
  Object.assign(process.env, {
    ZMX_DIR: zDir,
    BLIMPD_SOCKET: join(blimp, "blimpd.sock"),
    CLAUDE_CONFIG_DIR: claude,
    ANTIGRAVITY_APP_DATA_DIR: agy,
  });
  invalidateZmxListCache();

  try {
    Bun.spawnSync([zmxPath(), "attach", name, process.execPath, scriptFile], {
      cwd: work,
      env: zmxEnv(),
      stdin: "ignore",
      stdout: "ignore",
      stderr: "ignore",
    });
    if (opts.initialScreen) {
      await until(async () => (await zmxOutput("history", name)).includes("Confirm") || (await zmxOutput("history", name)).includes("confirm"), "initial trust screen");
    }
    let session: Awaited<ReturnType<typeof findSession>>;
    await until(async () => {
      session = await findSession(name);
      return !!session;
    }, "zmx session listed");
    await run({ name, work, keysFile, at: session!.created * 1000 });
  } finally {
    Bun.spawnSync([zmxPath(), "kill", name, "--force"], { env: zmxEnv(), stdin: "ignore", stdout: "ignore", stderr: "ignore" });
    invalidateZmxListCache();
    for (const [k, v] of Object.entries(prev)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    rmSync(zDir, { recursive: true, force: true });
    rmSync(root, { recursive: true, force: true });
  }
}

describe("answerOnce", () => {
  test("allows Antigravity folder trust before sessionId exists (Yes and No), and verifies label/at/type", async () => {
    await withFakeTrustSession(
      "agy-yes",
      {
        kind: "antigravity",
        initialScreen: agyTrustScreen("/tmp/x", "yes"),
      },
      async ({ name, work, keysFile, at }) => {
        const s = await findSession(name);
        expect(s?.sessionId).toBeUndefined();
        expect(s?.prompt).toEqual({
          kind: "trust",
          folder: "/tmp/x",
          options: ["Yes, I trust this folder", "No, exit"],
          answerable: true,
          at,
        });

        // Wrong label is rejected without typing.
        await expect(answerOnce(name, "bad-label", { type: "answer", at, pick: 0, label: "No, exit" })).rejects.toThrow("the question changed");
        expect(existsSync(keysFile)).toBe(false);

        // Interrupt before sessionId is still refused for Antigravity.
        const err = await answerOnce(name, "int-before-id", { type: "interrupt", at }).catch((e) => e);
        expect(err).toBeInstanceOf(HttpError);
        expect((err as HttpError).status).toBe(409);
        expect((err as HttpError).message).toBe("Antigravity hasn't started a conversation yet. Use its terminal.");

        // Valid Yes answer before sessionId succeeds and sends Enter.
        await answerOnce(name, "ok-yes", { type: "answer", at, pick: 0, label: "Yes, I trust this folder" });
        await until(() => existsSync(keysFile) && readFileSync(keysFile, "utf8").includes("\r"), "Enter written");
        expect(readFileSync(keysFile, "utf8")).toBe("\r");
        void work;
      },
    );

    // Pick 1 ("No, exit"): sends Down arrow, waits for screen cursor to move to "no", then sends Enter.
    await withFakeTrustSession(
      "agy-no",
      {
        kind: "antigravity",
        initialScreen: agyTrustScreen("/tmp/x", "yes"),
        downScreen: agyTrustScreen("/tmp/x", "no"),
      },
      async ({ name, keysFile, at }) => {
        await answerOnce(name, "ok-no", { type: "answer", at, pick: 1, label: "No, exit" });
        await until(() => existsSync(keysFile) && readFileSync(keysFile, "utf8").endsWith("\r"), "Down + Enter written");
        expect(readFileSync(keysFile, "utf8")).toBe("\x1b[200~\x1b[201~\x1b[B\r");
      },
    );
  }, 20_000);

  test("refuses Antigravity answer before sessionId when trust prompt is not on screen", async () => {
    await withFakeTrustSession(
      "agy-notrust",
      {
        kind: "antigravity",
        trusted: true,
      },
      async ({ name, at }) => {
        const err = await answerOnce(name, "no-prompt", { type: "answer", at, pick: 0, label: "Yes, I trust this folder" }).catch((e) => e);
        expect(err).toBeInstanceOf(HttpError);
        expect((err as HttpError).status).toBe(409);
        expect((err as HttpError).message).toBe("Antigravity hasn't started a conversation yet. Use its terminal.");
      },
    );
  });

  test("keeps existing Claude trust & missing-session behavior in answerOnce", async () => {
    const missing = await answerOnce("no-such-session-blimp", "m1", { type: "answer", at: 1, pick: 0, label: "Yes" }).catch((e) => e);
    expect(missing).toBeInstanceOf(HttpError);
    expect((missing as HttpError).status).toBe(404);

    await withFakeTrustSession(
      "claude-notrust",
      { kind: "claude" },
      async ({ name, at }) => {
        const err = await answerOnce(name, "c0", { type: "answer", at, pick: 0, label: "Yes, I trust this folder" }).catch((e) => e);
        expect(err).toBeInstanceOf(HttpError);
        expect((err as HttpError).status).toBe(409);
        expect((err as HttpError).message).toBe("open this session on the Mac");
      },
    );

    await withFakeTrustSession(
      "claude-trust",
      {
        kind: "claude",
        initialScreen: claudeTrustScreen("/tmp/c", "no"),
        downScreen: claudeTrustScreen("/tmp/c", "yes"),
      },
      async ({ name, keysFile, at }) => {
        await answerOnce(name, "c1", { type: "answer", at, pick: 0, label: "Yes, I trust this folder" });
        await until(() => existsSync(keysFile) && readFileSync(keysFile, "utf8").endsWith("\r"), "Claude Down + Enter");
        expect(readFileSync(keysFile, "utf8")).toBe("\x1b[200~\x1b[201~\x1b[B\r");
      },
    );
  }, 20_000);

  test("allows Codex Hooks need review before sessionId exists, PermissionRequest answer & deny, and request_user_input", async () => {
    const codexHooksScreen = (cursor: 1 | 2 | 3) =>
      [
        "  Hooks need review",
        "  3 hooks are new or changed.",
        "  Hooks can run outside the sandbox after you trust them.",
        "",
        `${cursor === 1 ? "›" : " "} 1. Review hooks`,
        `${cursor === 2 ? "›" : " "} 2. Trust all and continue`,
        `${cursor === 3 ? "›" : " "} 3. Continue without trusting (hooks won't run)`,
        "",
        "  enter confirm · esc skip",
      ].join("\n");

    const codexApprovalScreen = [
      "  Would you like to run the following command?",
      "    Environment: local",
      "    $ curl -sI https://example.com",
      "",
      "› 1. Yes, proceed (y)",
      "  2. Yes, and don't ask again for commands that start with `curl -sI https://example.com` (p)",
      "  3. No, and tell Codex what to do differently (esc)",
      "",
      "  Press enter to confirm or esc to cancel",
    ].join("\n");

    const zDir = mkdtempSync("/tmp/bz-cx-ans-");
    chmodSync(zDir, 0o700);
    const root = realpathSync(mkdtempSync(join(tmpdir(), "blimp-cx-answer-")));
    const blimp = join(root, "blimp");
    const claude = join(root, "claude");
    const codex = join(root, "codex");
    const rolloutDir = join(codex, "sessions", "2026", "12", "12");
    const work = join(root, "work");
    for (const d of [blimp, join(blimp, "status"), join(claude, "sessions"), rolloutDir, work]) mkdirSync(d, { recursive: true });

    const prev = {
      ZMX_DIR: process.env.ZMX_DIR,
      BLIMPD_SOCKET: process.env.BLIMPD_SOCKET,
      CLAUDE_CONFIG_DIR: process.env.CLAUDE_CONFIG_DIR,
      CODEX_HOME: process.env.CODEX_HOME,
    };
    Object.assign(process.env, {
      ZMX_DIR: zDir,
      BLIMPD_SOCKET: join(blimp, "blimpd.sock"),
      CLAUDE_CONFIG_DIR: claude,
      CODEX_HOME: codex,
    });
    invalidateZmxListCache();

    const spawned: string[] = [];
    const spawnResponder = (suffix: string, script: string) => {
      const name = `blimpunit-cx-${suffix}-${process.pid}`;
      const scriptFile = join(root, `pty-${suffix}.ts`);
      writeFileSync(scriptFile, script);
      Bun.spawnSync([zmxPath(), "attach", name, process.execPath, scriptFile], {
        cwd: work,
        env: zmxEnv(),
        stdin: "ignore",
        stdout: "ignore",
        stderr: "ignore",
      });
      spawned.push(name);
      return name;
    };

    try {
      // 1. Hooks need review before sessionId exists
      const hkKeys = join(root, "hk-keys.log");
      const hkName = spawnResponder(
        "hooks",
        `
import { appendFileSync } from "node:fs";
const s1 = ${JSON.stringify(codexHooksScreen(1))};
const s2 = ${JSON.stringify(codexHooksScreen(2))};
if (process.stdin.isTTY) process.stdin.setRawMode(true);
process.stdin.resume();
process.stdout.write(s1 + "\\n");
process.stdin.on("data", (buf) => {
  const s = buf.toString("utf8");
  appendFileSync(${JSON.stringify(hkKeys)}, s);
  if (s.includes("2")) process.stdout.write("\\x1b[2J\\x1b[H" + s2 + "\\n");
});
setInterval(() => {}, 60_000);
`,
      );
      writeFileSync(join(blimp, "session-kinds.json"), JSON.stringify({ [hkName]: "codex" }));
      await until(async () => (await zmxOutput("history", hkName)).includes("enter confirm"), "hooks screen");
      let hkSession: Awaited<ReturnType<typeof findSession>>;
      await until(async () => !!(hkSession = await findSession(hkName)) && hkSession.prompt?.tool === "CodexHooks", "hooks session");
      expect(hkSession!.sessionId).toBeUndefined();
      const hkAt = hkSession!.prompt!.at;

      const denyErr = await answerOnce(hkName, "hk-deny", { type: "deny", at: hkAt, text: "no" }).catch((e) => e);
      expect(denyErr).toBeInstanceOf(HttpError);
      expect((denyErr as HttpError).status).toBe(409);
      expect(existsSync(hkKeys)).toBe(false);

      await answerOnce(hkName, "hk-allow", { type: "answer", at: hkAt, pick: 0, label: "Trust all and continue" });
      await until(() => existsSync(hkKeys) && readFileSync(hkKeys, "utf8").endsWith("\r"), "Hooks 2 + Enter");
      expect(readFileSync(hkKeys, "utf8")).toBe("2\r");

      // 2. PermissionRequest deny: Esc writes turn_aborted to rollout, then reason + Enter are typed
      const permKeys = join(root, "perm-keys.log");
      const permSid = "019c0000-0000-7000-8000-000000000301";
      const permRollout = join(rolloutDir, `rollout-${permSid}.jsonl`);
      writeFileSync(permRollout, "{}\n");
      const permName = spawnResponder(
        "perm",
        `
import { appendFileSync } from "node:fs";
if (process.stdin.isTTY) process.stdin.setRawMode(true);
process.stdin.resume();
process.stdout.write(${JSON.stringify(codexApprovalScreen + "\n")});
process.stdin.on("data", (buf) => {
  const s = buf.toString("utf8");
  appendFileSync(${JSON.stringify(permKeys)}, s);
  if (s.includes("\\x1b") && !s.includes("\\x1b[200~")) {
    appendFileSync(${JSON.stringify(permRollout)}, JSON.stringify({ timestamp: new Date().toISOString(), type: "event_msg", payload: { type: "turn_aborted", reason: "interrupted" } }) + "\\n");
  }
});
setInterval(() => {}, 60_000);
`,
      );
      writeFileSync(join(blimp, "session-kinds.json"), JSON.stringify({ [hkName]: "codex", [permName]: "codex" }));
      await until(async () => (await zmxOutput("history", permName)).includes("Press enter to confirm"), "perm screen");
      const permAt = Date.now();
      writeFileSync(
        join(blimp, "status", `${permName}.json`),
        JSON.stringify({
          state: "waiting",
          at: permAt,
          since: permAt,
          sessionId: permSid,
          event: "PermissionRequest",
          prompt: {
            kind: "permission",
            tool: "Bash",
            summary: "Ran `curl -sI https://example.com`",
            input: "curl -sI https://example.com",
            options: ["Yes, proceed", "No"],
            keys: ["1", "\x1b"],
            answerable: true,
          },
        }),
      );
      let permSession: Awaited<ReturnType<typeof findSession>>;
      await until(async () => !!(permSession = await findSession(permName)) && permSession.prompt?.options?.length === 3, "perm enriched");
      await answerOnce(permName, "perm-deny", { type: "deny", at: permAt, text: "use wget instead" });
      await until(() => existsSync(permKeys) && readFileSync(permKeys, "utf8").endsWith("\r"), "deny reason + Enter");
      expect(readFileSync(permKeys, "utf8")).toBe("\x1b[200~\x1b[201~\x1b\x1b[200~use wget instead\x1b[201~\r");

      // 3. request_user_input multi-question answer
      const qKeys = join(root, "q-keys.log");
      const qSid = "019c0000-0000-7000-8000-000000000302";
      const qRollout = join(rolloutDir, `rollout-${qSid}.jsonl`);
      const qScreen = (n: number) =>
        [
          `  Question ${n}/2 (${3 - n} unanswered)`,
          n === 1 ? "  Which fruit?" : "  Which color?",
          "",
          n === 1 ? "  › 1. Apple" : "  › 1. Red",
          n === 1 ? "    2. Pear" : "    2. Blue",
          "    3. None of the above  Optionally, add details in notes (tab)",
          "",
          "  tab to add notes | enter to submit answer | esc to interrupt",
        ].join("\n");
      const qAt = Date.now() - 1000;
      writeFileSync(
        qRollout,
        JSON.stringify({
          timestamp: new Date(qAt).toISOString(),
          type: "response_item",
          payload: {
            type: "function_call",
            call_id: "call_ans_q",
            name: "request_user_input",
            arguments: JSON.stringify({
              questions: [
                { id: "fruit", question: "Which fruit?", options: [{ label: "Apple" }, { label: "Pear" }] },
                { id: "color", question: "Which color?", options: [{ label: "Red" }, { label: "Blue" }] },
              ],
            }),
          },
        }) + "\n",
      );
      const qName = spawnResponder(
        "question",
        `
import { appendFileSync } from "node:fs";
if (process.stdin.isTTY) process.stdin.setRawMode(true);
process.stdin.resume();
process.stdout.write(${JSON.stringify(qScreen(1) + "\n")});
process.stdin.on("data", (buf) => {
  const s = buf.toString("utf8");
  appendFileSync(${JSON.stringify(qKeys)}, s);
  if (s.includes("2")) process.stdout.write("\\x1b[2J\\x1b[H" + ${JSON.stringify(qScreen(2))} + "\\n");
});
setInterval(() => {}, 60_000);
`,
      );
      writeFileSync(join(blimp, "session-kinds.json"), JSON.stringify({ [hkName]: "codex", [permName]: "codex", [qName]: "codex" }));
      writeFileSync(join(blimp, "session-conversations.json"), JSON.stringify({ [qName]: qSid }));
      writeFileSync(join(blimp, "status", `${qName}.json`), JSON.stringify({ state: "working", at: qAt - 500, since: qAt - 500, sessionId: qSid }));
      await until(async () => (await zmxOutput("history", qName)).includes("Question 1/2"), "question 1 screen");
      let qSession: Awaited<ReturnType<typeof findSession>>;
      await until(async () => !!(qSession = await findSession(qName)) && qSession.prompt?.kind === "question" && qSession.prompt.answerable, "question session");
      await answerOnce(qName, "q-ok", {
        type: "answer",
        at: qSession!.prompt!.at,
        answers: [{ picks: [1] }, { picks: [0] }],
        labels: [["Pear"], ["Red"]],
      });
      await until(() => existsSync(qKeys) && readFileSync(qKeys, "utf8") === "21", "question digits");
      expect(readFileSync(qKeys, "utf8")).toBe("21");
    } finally {
      for (const name of spawned) {
        Bun.spawnSync([zmxPath(), "kill", name, "--force"], { env: zmxEnv(), stdin: "ignore", stdout: "ignore", stderr: "ignore" });
      }
      invalidateZmxListCache();
      for (const [k, v] of Object.entries(prev)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
      rmSync(zDir, { recursive: true, force: true });
      rmSync(root, { recursive: true, force: true });
    }
  }, 20_000);
});
