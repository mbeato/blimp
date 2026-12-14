// Starts a real blimpd on a temp socket and talks to it like the app does, against real zmx sessions.
// Every zmx session made here is named blimptest-* and killed at the end; nothing else is touched.

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { appendFileSync, chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, join } from "node:path";
import pkg from "../package.json";
import { promptFromHook } from "../src/prompt";
import { findChrome } from "../src/browser/chrome";
import { coordinatorDir, coordinatorName } from "../src/coordinator";
import { projectFolderName } from "../src/folders";
import { addOpened } from "../src/opened";
import { readPhoneToken } from "../src/server";
import { parseZmxList, realDir, zmxPath } from "../src/sessions";
import { visualKey } from "../src/visuals/store";
import { widgetKey } from "../src/widget";

const tmp = mkdtempSync(join(tmpdir(), "blimp-server-"));
const sock = join(tmp, "blimpd.sock");
// CODEX_HOME and ANTIGRAVITY_APP_DATA_DIR too: blimpd must not read the host's real Codex or Antigravity sessions.
const env: Record<string, string | undefined> = {
  ...process.env,
  BLIMPD_SOCKET: sock,
  CLAUDE_CONFIG_DIR: join(tmp, "claude"),
  CODEX_HOME: join(tmp, "codex"),
  ANTIGRAVITY_APP_DATA_DIR: join(tmp, "antigravity"),
};
delete env.ZMX_SESSION; // inside zmx, `zmx attach` would switch sessions instead of creating one
const tag = `blimptest-${process.pid}`;
const made: string[] = [];
let server: ReturnType<typeof Bun.spawn>;
let token = "";
// Files tests need a folder inside the real home; it's removed afterwards.
const homeDir = realpathSync(mkdtempSync(join(homedir(), ".blimptest-")));

const zmx = (...args: string[]) => Bun.spawnSync([zmxPath(), ...args], { env, stdin: "ignore", stdout: "pipe", stderr: "ignore" });
const zmxNames = () => parseZmxList(zmx("list").stdout.toString()).map((s) => s.name);

async function until<T>(f: () => T | Promise<T>, what: string, ms = 5000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = await f();
    if (v) return v;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await Bun.sleep(25);
  }
}

// What a stand-in has read into `file`, once keys typed at it stop coming: a loop that types until the
// screen shows the change can have one more key on its way (a busy machine, tests running side by side).
async function settled(file: string): Promise<string> {
  let last = readFileSync(file, "utf8");
  await until(async () => {
    await Bun.sleep(300);
    const now = readFileSync(file, "utf8");
    const same = now === last;
    last = now;
    return same;
  }, `the keys typed into ${file} to stop coming`);
  return last;
}

// A zmx session running sh (or cmd). No pipes: the session daemon would inherit them.
async function shSession(suffix: string, cmd = ["sh"]): Promise<string> {
  const name = `${tag}-${suffix}`;
  made.push(name);
  Bun.spawnSync([zmxPath(), "attach", name, ...cmd], { env, cwd: tmp, stdin: "ignore", stdout: "ignore", stderr: "ignore" });
  await until(() => zmxNames().includes(name), `zmx session ${name}`);
  return name;
}

const api = (path: string, init: RequestInit = {}, auth = true) =>
  fetch(`http://blimpd${path}`, {
    ...init,
    unix: sock,
    headers: { ...(auth ? { Authorization: `Bearer ${token}` } : {}), ...(init.headers as any) },
  } as any);

// A WebSocket that records everything it gets.
function socket(path: string) {
  const ws = new WebSocket(`ws+unix://${sock}:${path}${path.includes("?") ? "&" : "?"}token=${token}`);
  ws.binaryType = "arraybuffer";
  const s = { ws, text: "", messages: [] as any[], closed: undefined as undefined | { code: number; reason: string } };
  ws.onmessage = (e) => {
    if (typeof e.data === "string") s.messages.push(JSON.parse(e.data));
    else s.text += new TextDecoder().decode(e.data);
  };
  ws.onclose = (e) => (s.closed = { code: e.code, reason: e.reason });
  const opened = new Promise<typeof s>((res, rej) => {
    ws.onopen = () => res(s);
    ws.onerror = () => rej(new Error(`websocket ${path} failed`));
  });
  return opened;
}
const type = (ws: WebSocket, keys: string) => ws.send(new TextEncoder().encode(keys));
// A screen's text with its line ends taken out: a long line (macOS has a long temp folder path) wraps on the screen.
const flat = (text: string) => text.replace(/\r?\n/g, "");
// A busy session can be listed as unreachable, with no pid or client count: that's not 0 clients.
const clients = (name: string) => parseZmxList(zmx("list").stdout.toString()).find((s) => s.name === name && s.pid > 0)?.clients;

// blimpd's commands, as a session runs them, against this test's blimpd.
const mainTs = join(import.meta.dir, "..", "src", "main.ts");
async function cli(args: string[], extra: Record<string, string> = {}) {
  const p = Bun.spawn(["bun", mainTs, ...args], { env: { ...env, ...extra }, stdout: "pipe", stderr: "pipe" });
  const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  return { code, out: out.trim(), err: err.trim() };
}

// POST /sessions runs `$SHELL -l -i -c 'exec claude "$@"' claude`. This stand-in for the login shell
// runs such a script with sh (blimpd's lookup too), after $BLIMP_TEST_PROFILE as a login profile
// when there is one, and is a plain shell that echoes input otherwise. The scripts find the stand-ins for claude and codex
// below, first on PATH: they print the terminal size they were started with, their arguments and
// the GLM settings they got, then echo input, so no real Claude starts. Given --worktree <name>, they make
// <here>/.claude/worktrees/<name> as Claude does, except names that ask them to end at once instead (after a second, as
// Claude takes to load; quicker, zmx would refuse the start): gone-* with nothing said, refused-* after
// Claude's own error line.
const fakeShell = join(tmp, "fake-shell");
writeFileSync(
  fakeShell,
  `#!/bin/sh
[ "$1" = -l ] && shift
[ "$1" = -i ] && shift
[ -n "$BLIMP_TEST_PROFILE" ] && [ -f "$BLIMP_TEST_PROFILE" ] && . "$BLIMP_TEST_PROFILE"
[ "$1" = -c ] && shift && exec /bin/sh -c "$@"
echo "fake-shell size=$(stty size)"
exec cat
`,
);
chmodSync(fakeShell, 0o755);
const fakeBin = join(tmp, "bin");
mkdirSync(fakeBin);
for (const cmd of ["claude", "codex"]) {
  writeFileSync(
    join(fakeBin, cmd),
    `#!/bin/sh
echo "fake-${cmd} size=$(stty size)"
echo "args:[$*]"
echo "url=$ANTHROPIC_BASE_URL zaitoken=\${BLIMP_ZAI_TOKEN-unset} window=\${CLAUDE_CODE_MAX_CONTEXT_TOKENS-unset}"
echo "model=$ANTHROPIC_MODEL fast=$ANTHROPIC_DEFAULT_HAIKU_MODEL apikey=\${ANTHROPIC_API_KEY-unset} custom=$CUSTOM_VAR"
[ -n "$ANTHROPIC_AUTH_TOKEN" ] && [ "$ANTHROPIC_AUTH_TOKEN" = "$(cat "$HOME/.config/zai/key")" ] && echo "token=from-key-file"
wt=; prev=; for a; do [ "$a" = -- ] && break; [ "$prev" = --worktree ] && wt=$a; prev=$a; done
case "$wt" in
  "") ;;
  gone-*) sleep 1; exit 0 ;;
  refused-*) echo "Error creating worktree: Workspace trust not yet accepted for $PWD"; sleep 1; exit 1 ;;
  *) mkdir -p ".claude/worktrees/$wt" ;;
esac
exec cat
`,
  );
  chmodSync(join(fakeBin, cmd), 0o755);
}

// A stand-in gh: `gh pr list --head <branch> …` lists one pull request naming the folder it ran in and the branch.
writeFileSync(
  join(fakeBin, "gh"),
  `#!/bin/sh
[ "$1 $2 $3" = "pr list --head" ] || exit 1
printf '[{"number":7,"title":"in %s for %s","state":"OPEN","url":"https://github.com/o/r/pull/7"}]\\n' "$(basename "$(pwd)")" "$4"
`,
);
chmodSync(join(fakeBin, "gh"), 0o755);

beforeAll(async () => {
  // No naming here: the stand-in claude above isn't one that answers with a name (see "names").
  writeFileSync(join(tmp, "config.json"), JSON.stringify({ names: false }));
  server = Bun.spawn(["bun", join(import.meta.dir, "..", "src", "main.ts"), "serve"], {
    env: { ...env, SHELL: fakeShell, PATH: `${fakeBin}:${env.PATH}` },
    stdout: "pipe",
    stderr: "inherit",
  });
  await until(() => {
    try {
      return statSync(sock).isSocket() && (token = readFileSync(join(tmp, "token"), "utf8").trim());
    } catch {
      return false;
    }
  }, "blimpd to start");
});

// More than the default 5 s: this many zmx kills take longer. All at once: one takes about half a
// second, and one after another the 70-odd sessions ran past the limit and stayed on.
afterAll(async () => {
  server?.kill();
  // --force: a session flooding its terminal (`yes`) is too busy to answer a plain kill, and stayed on.
  await Promise.all(made.map((name) => Bun.spawn([zmxPath(), "kill", name, "--force"], { env, stdin: "ignore", stdout: "ignore", stderr: "ignore" }).exited));
  rmSync(tmp, { recursive: true, force: true });
  rmSync(homeDir, { recursive: true, force: true });
}, 30000);

// Usage (usage/): this blimpd's Claude and Codex folders are empty temp ones. Early in the file, so the scan
// blimpd starts 30 s after its start hasn't run yet: the first GET /usage starts it.
describe("usage", () => {
  test("GET /usage: bad days or tz are 400; before the first scan has ended it says scanning, then it answers", async () => {
    for (const p of ["/usage?days=0", "/usage?days=3661", "/usage?days=1.5", "/usage?days=x", "/usage?tz=841", "/usage/now?tz=-841"]) expect((await api(p)).status).toBe(400);
    const zero = { replies: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, helperCost: 0 };
    expect(await (await api("/usage")).json()).toEqual({ scanning: true, totals: zero, days: [], accounts: [], models: [], projects: [], unpriced: [] });
    const done = await until(async () => {
      const v = await (await api("/usage?days=7&tz=-300")).json();
      return !v.scanning && v;
    }, "the first usage scan to end", 20_000);
    // No replies at all: the range is today alone.
    expect(done).toMatchObject({ scanning: false, totals: zero, accounts: [], models: [], projects: [], unpriced: [] });
    expect(done.days).toHaveLength(1);
    expect(statSync(join(tmp, "usage", "usage.db")).mode & 0o777).toBe(0o600);
  }, 30_000);

  test("GET /usage by dates: from and to must be real dates, from not after to; with days too, the dates win", async () => {
    for (const p of ["/usage?from=2026-12-01", "/usage?to=2026-12-01", "/usage?from=2026-02-30&to=2026-03-01", "/usage?from=2026-12-1&to=2026-12-10", "/usage?from=x&to=2026-12-10", "/usage?from=2026-12-10&to=2026-12-01"]) {
      const r = await api(p);
      expect(r.status).toBe(400);
      expect(await r.text()).toMatch(/from|to/);
    }
    // No replies: dates before today are no days at all; a range up to today is today alone.
    expect(await (await api("/usage?from=2020-01-01&to=2020-01-31&tz=60")).json()).toMatchObject({ scanning: false, days: [] });
    const today = new Date(Date.now() + 60 * 60_000).toISOString().slice(0, 10);
    const v = await (await api(`/usage?from=2020-01-01&to=2099-12-31&tz=60&days=0`)).json();
    expect(v.days.map((d: { day: string }) => d.day)).toEqual([today]);
    expect(v.range).toEqual({ from: today, to: today });
    expect(v.hours).toHaveLength(24);
  });

  test("GET /usage/now: no account, no Codex limit, nothing today, no status line step", async () => {
    const r = await api("/usage/now?tz=60");
    expect(r.status).toBe(200);
    expect(await r.json()).toEqual({ accounts: [], today: { cost: 0, tokens: 0 }, statusline: false });
  });
});

describe("token", () => {
  test("token file is 64 hex chars, readable only by you; socket and folder too", () => {
    expect(token).toMatch(/^[0-9a-f]{64}$/);
    expect(statSync(join(tmp, "token")).mode & 0o777).toBe(0o600);
    expect(statSync(sock).mode & 0o777).toBe(0o600);
    expect(statSync(tmp).mode & 0o777).toBe(0o700);
  });

  test("401 without or with a wrong token, CORS only once authorized", async () => {
    const none = await api("/health", {}, false);
    expect(none.status).toBe(401);
    // A readable 401 would tell any web page that this port is blimp.
    expect(none.headers.get("access-control-allow-origin")).toBeNull();
    expect((await api("/health", { headers: { Authorization: "Bearer " + "0".repeat(64) } }, false)).status).toBe(401);
    expect((await api("/sessions?token=nope", {}, false)).status).toBe(401);

    const ok = await api("/health");
    expect(ok.status).toBe(200);
    expect(ok.headers.get("access-control-allow-origin")).toBe("*");
    expect(await ok.json()).toEqual({ version: pkg.version, home: realpathSync(homedir()) });
  });

  test("preflight needs no token", async () => {
    const r = await api("/sessions", { method: "OPTIONS" }, false);
    expect(r.status).toBe(204);
    expect(r.headers.get("access-control-allow-headers")).toBe("Authorization, Content-Type");
    expect(r.headers.get("access-control-allow-methods")).toBe("GET, POST, PUT, PATCH, DELETE, OPTIONS");
  });
});

describe("phone token", () => {
  const phoneFile = join(tmp, "phone-token");
  const phone = "c0ffee".repeat(10) + "abcd";
  const asPhone = (path: string) => api(path, { headers: { Authorization: `Bearer ${phone}` } }, false);
  const ws = (path: string, t: string) => {
    const w = new WebSocket(`ws+unix://${sock}:${path}?token=${t}`);
    const s = { w, messages: [] as any[], closed: undefined as undefined | { code: number; reason: string } };
    w.onmessage = (e) => s.messages.push(JSON.parse(e.data as string));
    w.onclose = (e) => (s.closed = { code: e.code, reason: e.reason });
    return s;
  };

  test("works for HTTP and a WebSocket; deleted, it's refused at once, open sockets close, the Mac's goes on", async () => {
    writeFileSync(phoneFile, phone + "\n", { mode: 0o600 });
    const ok = await asPhone("/health");
    expect(ok.status).toBe(200);
    expect(ok.headers.get("access-control-allow-origin")).toBe("*");
    const events = ws("/events", phone);
    await until(() => events.messages.some((m) => m.type === "sessions"), "the phone's events socket");

    rmSync(phoneFile);
    // No restart and no wait: the next request already fails.
    const no = await asPhone("/health");
    expect(no.status).toBe(401);
    expect(no.headers.get("access-control-allow-origin")).toBeNull();
    const refused = ws("/events", phone);
    await until(() => refused.closed, "the refused socket to close");
    expect(refused.messages).toEqual([]);
    // The socket opened before the revoke is closed too.
    await until(() => events.closed, "the open phone socket to close", 3000);
    expect(events.closed!.code).toBe(4001);

    expect((await api("/health")).status).toBe(200);
    const mac = await socket("/events");
    await Bun.sleep(1500); // past the check that closed the phone's socket
    expect(mac.closed).toBeUndefined();
    mac.ws.close();
  });

  test("a Mac socket stays open while a phone token comes and goes", async () => {
    const mac = await socket("/events");
    writeFileSync(phoneFile, phone, { mode: 0o600 });
    await Bun.sleep(1200);
    rmSync(phoneFile);
    await Bun.sleep(1200);
    expect(mac.closed).toBeUndefined();
    mac.ws.close();
  });

  test("an empty or missing phone-token file lets no empty token in", async () => {
    for (const write of [true, false]) {
      if (write) writeFileSync(phoneFile, "\n", { mode: 0o600 });
      expect((await api("/health?token=", {}, false)).status).toBe(401);
      expect((await api("/health", { headers: { Authorization: "Bearer " } }, false)).status).toBe(401);
      const s = ws("/events", "");
      await until(() => s.closed, "the empty-token socket to close");
      expect(s.messages).toEqual([]);
    }
    rmSync(phoneFile, { force: true });
  });

  test("readPhoneToken cache invalidates immediately on rapid overwrite, settled overwrite, and revoke", async () => {
    const dir = mkdtempSync(join(tmpdir(), "blimp-tok-cache-"));
    const file = join(dir, "phone-token");
    try {
      expect(readPhoneToken(dir)).toBe("");
      const tok1 = "a".repeat(64);
      const tok2 = "b".repeat(64);
      const tok3 = "c".repeat(64);
      // Same-length in-place overwrite within the same millisecond must never return stale token.
      writeFileSync(file, tok1, { mode: 0o600 });
      expect(readPhoneToken(dir)).toBe(tok1);
      writeFileSync(file, tok2, { mode: 0o600 });
      expect(readPhoneToken(dir)).toBe(tok2);
      // Wait past the racy-timestamp window so the cache settles and hits, then overwrite and revoke.
      await Bun.sleep(60);
      expect(readPhoneToken(dir)).toBe(tok2);
      expect(readPhoneToken(dir)).toBe(tok2);
      writeFileSync(file, tok3, { mode: 0o600 });
      expect(readPhoneToken(dir)).toBe(tok3);
      rmSync(file);
      expect(readPhoneToken(dir)).toBe("");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

test("refuses to start when zmx's socket folder is writable by others", async () => {
  // Whoever can write that folder can swap a session's socket for their own and get what you type.
  const dir = mkdtempSync(join(tmpdir(), "bz"));
  mkdirSync(join(dir, "zmx"));
  chmodSync(join(dir, "zmx"), 0o777);
  const p = Bun.spawn(["bun", join(import.meta.dir, "..", "src", "main.ts"), "serve"], {
    env: { ...env, BLIMPD_SOCKET: join(dir, "s.sock"), ZMX_DIR: join(dir, "zmx") },
    stdout: "pipe",
    stderr: "pipe",
  });
  const killer = setTimeout(() => p.kill(), 3000); // before the test timeout, which would kill the main blimpd too
  const [err, code] = [await new Response(p.stderr).text(), await p.exited];
  clearTimeout(killer);
  rmSync(dir, { recursive: true, force: true });
  expect(code).toBe(1);
  expect(err).toContain(`blimpd: zmx's socket folder ${join(dir, "zmx")} is writable by others`);
});

describe("terminal", () => {
  test("404 for an unknown session, and no session gets created", async () => {
    const r = await api(`/sessions/${tag}-nope/attach?token=${token}`);
    expect(r.status).toBe(404);
    expect(zmxNames()).not.toContain(`${tag}-nope`);
  });

  test("attach, type, resize, a second socket, close: the session lives on", async () => {
    const name = await shSession("a");
    const a = await socket(`/sessions/${name}/attach?cols=80&rows=24`);
    // The quotes keep the typed command from matching what we wait for: only the output can.
    type(a.ws, 'echo hel""lo\r');
    await until(() => a.text.includes("hello"), "echo output");

    a.ws.send(JSON.stringify({ type: "resize", cols: 101, rows: 33 }));
    await Bun.sleep(100);
    type(a.ws, "stty size\r");
    await until(() => a.text.includes("33 101"), "resized terminal");

    const b = await socket(`/sessions/${name}/attach?cols=101&rows=33`);
    type(b.ws, 'echo two""sockets\r');
    await until(() => a.text.includes("twosockets") && b.text.includes("twosockets"), "output on both sockets");

    a.ws.close();
    b.ws.close();
    await until(() => a.closed && b.closed, "sockets to close");
    // Each socket's zmx client is gone, the session itself isn't.
    await until(() => clients(name) === 0, "zmx clients to detach");
    expect(zmxNames()).toContain(name);
    // And it can be attached again.
    const c = await socket(`/sessions/${name}/attach`);
    type(c.ws, 'echo ag""ain\r');
    await until(() => c.text.includes("again"), "output after reattach");
    c.ws.close();
  });

  test("closes with 4000 'ended' when the session ends", async () => {
    const name = await shSession("b");
    const s = await socket(`/sessions/${name}/attach`);
    type(s.ws, "exit\r");
    await until(() => s.closed, "socket to close");
    expect(s.closed).toEqual({ code: 4000, reason: "ended" });
  });

  test("closes with 4001 'detached' on ctrl+\\, and the session keeps running", async () => {
    const name = await shSession("d");
    const s = await socket(`/sessions/${name}/attach`);
    type(s.ws, "\x1c");
    await until(() => s.closed, "socket to close");
    expect(s.closed).toEqual({ code: 4001, reason: "detached" });
    expect(zmxNames()).toContain(name);
  });

  test("a client that stops reading is closed with 1013 past 8 MB, and its zmx client is killed", async () => {
    const name = await shSession("flood", ["yes"]);
    // A separate process that upgrades, then blocks its thread (so it reads nothing) until `go` exists.
    // Then it reads on until the close frame and prints its code.
    const go = join(tmp, "go");
    const script = join(tmp, "stalled-client.js");
    writeFileSync(
      script,
      `import { existsSync } from "node:fs";
      const [sock, path, go] = process.argv.slice(2);
      let tail = Buffer.alloc(0), stalled = false;
      await Bun.connect({ unix: sock, socket: {
        open(s) { s.write("GET " + path + " HTTP/1.1\\r\\nHost: blimpd\\r\\nUpgrade: websocket\\r\\nConnection: Upgrade\\r\\n" +
          "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\\r\\nSec-WebSocket-Version: 13\\r\\n\\r\\n"); },
        data(s, d) {
          if (!stalled) { stalled = true; while (!existsSync(go)) Bun.sleepSync(50); }
          tail = Buffer.concat([tail, d]).subarray(-256);
          // An unmasked close frame at the very end: 0x88, length, 2-byte code, reason.
          for (let i = tail.length - 4; i >= 0; i--)
            if (tail[i] === 0x88 && tail[i + 1] === tail.length - i - 2) { console.log(tail.readUInt16BE(i + 2)); process.exit(0); }
        },
      }});`,
    );
    const child = Bun.spawn(["bun", script, sock, `/sessions/${name}/attach?token=${token}`, go], { stdout: "pipe", stderr: "inherit" });
    try {
      await until(() => clients(name) === 1, "the stalled client to attach");
      await until(() => clients(name) === 0, "blimpd to drop the stalled client", 15000);
      writeFileSync(go, "");
      expect((await new Response(child.stdout).text()).trim()).toBe("1013");
      expect(zmxNames()).toContain(name);
    } finally {
      child.kill();
      zmx("kill", name);
    }
  }, 30000);
});

describe("chat", () => {
  // A stand-in Claude: reads lines, answers `size` with its terminal size, echoes the rest with
  // ESC shown as ~ (zmx draws output through a terminal emulator, which would swallow a raw ESC).
  const LOOP = `while IFS= read -r l; do case "$l" in size) echo "sz=$(stty size)";; *wait-now*) [ -n "$WAIT_FILE" ] && printf %s "$WAIT_JSON" > "$WAIT_FILE"; printf 'got:%s\n' "$(printf %s "$l" | tr '\033' '~')";; ask) printf 'Do you want to proceed?\\n 1. Yes\\n 2. Yes, and always\\n 3. No\\n';; *) printf 'got:%s\\n' "$(printf %s "$l" | tr '\\033' '~')";; esac; done`;
  const claudeDir = join(tmp, "claude");
  const T = new Date().toISOString();
  const tline = (o: object) => JSON.stringify({ timestamp: T, ...o }) + "\n";

  // A session that looks like Claude to blimpd: its pid has a status file naming a transcript.
  async function fakeClaude(suffix: string, sessionId: string, lines: string[], cmd = ["sh", "-c", LOOP], cwd = tmp) {
    const name = await shSession(suffix, cmd);
    const pid = parseZmxList(zmx("list").stdout.toString()).find((s) => s.name === name)!.pid;
    mkdirSync(join(claudeDir, "sessions"), { recursive: true });
    mkdirSync(join(claudeDir, "projects", "p"), { recursive: true });
    const transcript = join(claudeDir, "projects", "p", `${sessionId}.jsonl`);
    writeFileSync(transcript, lines.join(""));
    writeFileSync(join(claudeDir, "sessions", `${pid}.json`), JSON.stringify({ sessionId, cwd, status: "idle" }));
    return { name, pid, transcript };
  }
  const user = (uuid: string, text: string) => tline({ type: "user", uuid, message: { role: "user", content: text } });
  const said = (uuid: string, text: string) => tline({ type: "assistant", uuid, message: { role: "assistant", content: [{ type: "text", text }] } });
  // Enter from the viewer until what the chat client typed shows up: under load the chat client's
  // keys can land after the viewer's first Enter.
  const enterUntil = (v: Awaited<ReturnType<typeof socket>>, want: string, what: string) =>
    until(() => (type(v.ws, "\r"), v.text.includes(want)), what);

  test("history on connect, appends as the transcript grows, reset on a new conversation", async () => {
    const sid = "11111111-1111-1111-1111-111111111111";
    const { pid, transcript, name } = await fakeClaude("chat1", sid, [user("u1", "hello"), said("a1", "hi there")]);
    const c = await socket(`/sessions/${name}/chat`);
    await until(() => c.messages.find((m) => m.type === "history"), "history");
    expect(c.messages[0].messages.map((m: any) => [m.role, m.text])).toEqual([["user", "hello"], ["assistant", "hi there"]]);

    appendFileSync(transcript, said("a2", "more"));
    await until(() => c.messages.find((m) => m.type === "append"), "append", 3000);
    expect(c.messages.find((m) => m.type === "append").messages[0].text).toBe("more");

    const sid2 = "22222222-2222-2222-2222-222222222222";
    writeFileSync(join(claudeDir, "projects", "p", `${sid2}.jsonl`), user("u9", "fresh"));
    writeFileSync(join(claudeDir, "sessions", `${pid}.json`), JSON.stringify({ sessionId: sid2, cwd: tmp, status: "idle" }));
    await until(() => c.messages.some((m) => m.type === "reset"), "reset", 4000);
    await until(() => c.messages.filter((m) => m.type === "history").length === 2, "second history");
    expect(c.messages.at(-1).messages.map((m: any) => m.text)).toEqual(["fresh"]);
    c.ws.close();
  });

  test("?draft=1 (the Mac's live preview) is accepted", async () => {
    const { name } = await fakeClaude("chat-draft", "d7d7d7d7-7777-4777-8777-d7d7d7d7d7d7", [user("u1", "hello")]);
    const c = await socket(`/sessions/${name}/chat?draft=1`);
    await until(() => c.messages.find((m) => m.type === "history"), "history");
    expect(c.messages[0].messages.map((m: any) => m.text)).toEqual(["hello"]);
    c.ws.close();
  });

  test("a reply after blimpd started is unread until an app says it was on screen", async () => {
    const sid = "5eee5eee-5eee-4eee-8eee-5eee5eee5eee";
    // after blimpd's start, unlike T
    const late = (uuid: string, text: string) =>
      JSON.stringify({ timestamp: new Date(Date.now() + 1000).toISOString(), type: "assistant", uuid, message: { role: "assistant", content: [{ type: "text", text }] } }) + "\n";
    const { name, transcript } = await fakeClaude("unread", sid, [user("u1", "hi"), said("a1", "an old reply")]);
    const listed = async () => (await (await api("/sessions")).json()).find((s: any) => s.name === name);
    expect((await listed()).unread).toBe(false);
    appendFileSync(transcript, late("a2", "a new reply"));
    await until(async () => (await listed()).unread === true, "the new reply to be unread");
    const seen = (sessionId: string) => api("/seen", { method: "POST", body: JSON.stringify({ sessionId }) });
    expect((await seen(sid)).status).toBe(204);
    expect((await listed()).unread).toBe(false);
    expect((await seen("not-an-id")).status).toBe(400);
  });

  test("two Claude sessions on the same branch that edited the same file each show the checkout and the branch's pull requests, and nothing about the other", async () => {
    const repo = join(realpathSync(tmp), "work-repo");
    mkdirSync(repo);
    const git = (...args: string[]) => Bun.spawnSync(["git", "-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd: repo, stdout: "ignore", stderr: "ignore" }).exitCode;
    expect(git("init", "-q", "-b", "feat")).toBe(0);
    writeFileSync(join(repo, "a.ts"), "a");
    git("add", ".");
    expect(git("commit", "-q", "-m", "a")).toBe(0);
    const edit = (id: string) => tline({ type: "assistant", cwd: repo, message: { role: "assistant", content: [{ type: "tool_use", id, name: "Edit", input: { file_path: join(repo, "a.ts") } }] } });
    const a = await fakeClaude("work1", "8a8a8a8a-8a8a-4a8a-8a8a-8a8a8a8a8a8a", [user("u1", "fix a"), edit("t1")]);
    const b = await fakeClaude("work2", "8b8b8b8b-8b8b-4b8b-8b8b-8b8b8b8b8b8b", [user("u1", "also fix a"), edit("t2")]);
    const listed = async (name: string) => (await (await api("/sessions")).json()).find((s: any) => s.name === name);
    const work = await until(async () => {
      const w = (await listed(a.name)).work;
      return w?.prs && w;
    }, "the checkout and pull requests", 10000);
    expect(work).toEqual({
      branch: "feat",
      root: repo,
      prs: [{ number: 7, title: "in work-repo for feat", state: "OPEN", url: "https://github.com/o/r/pull/7" }],
    });
    expect((await listed(b.name)).work).toEqual(work);
    expect(JSON.stringify(await (await api("/sessions")).json())).not.toContain('"clash"');
  });

  test("a session in its own worktree: tool summaries name files from the folder Claude is in", async () => {
    const wt = join(tmp, ".claude", "worktrees", "chat-wt");
    mkdirSync(wt, { recursive: true });
    const edit = tline({ type: "assistant", cwd: wt, message: { role: "assistant", content: [{ type: "tool_use", id: "t1", name: "Edit", input: { file_path: join(wt, "src", "a.ts") } }] } });
    const { name } = await fakeClaude("chat-wt", "9c9c9c9c-9c9c-4c9c-8c9c-9c9c9c9c9c9c", [user("u1", "fix a"), edit], undefined, wt);
    const row = ((await (await api("/sessions")).json()) as any[]).find((s) => s.name === name);
    expect([row.dir, row.cwd]).toEqual([realpathSync(tmp), wt]);
    const c = await socket(`/sessions/${name}/chat`);
    await until(() => c.messages.find((m) => m.type === "history"), "history");
    expect(c.messages[0].messages.find((m: any) => m.role === "tool").summary).toBe("Edited src/a.ts");
    c.ws.close();
  });

  test("GET /conversations/<id>/messages: a past conversation's messages, without starting Claude", async () => {
    const sid = "6eee6eee-6eee-4eee-8eee-6eee6eee6eee";
    const dir = join(homeDir, "past");
    mkdirSync(dir, { recursive: true });
    const folder = join(claudeDir, "projects", dir.replace(/[^A-Za-z0-9]/g, "-"));
    mkdirSync(folder, { recursive: true });
    writeFileSync(join(folder, `${sid}.jsonl`), user("u1", "fix the login") + said("a1", "fixed"));
    const get = (id: string, d: string) => api(`/conversations/${id}/messages?dir=${encodeURIComponent(d)}`);
    const r = await get(sid, dir);
    expect(r.status).toBe(200);
    expect((await r.json()).map((m: any) => [m.role, m.text])).toEqual([["user", "fix the login"], ["assistant", "fixed"]]);
    expect((await get("7eee7eee-7eee-4eee-8eee-7eee7eee7eee", dir)).status).toBe(404);
    expect((await get(sid, tmp)).status).toBe(403);
    expect((await api(`/conversations/${sid}/messages`)).status).toBe(400);
  });

  test("history of a long transcript is its last 200 messages", async () => {
    const lines = Array.from({ length: 3000 }, (_, i) => (i % 2 ? said(`a${i}`, `answer ${i}`) : user(`u${i}`, `prompt ${i}`)));
    const { name } = await fakeClaude("chat10", "99999999-9999-9999-9999-999999999999", lines);
    const c = await socket(`/sessions/${name}/chat`);
    const h = await until(() => c.messages.find((m) => m.type === "history"), "history");
    expect(h.messages.map((m: any) => m.id)).toEqual(Array.from({ length: 200 }, (_, i) => (i % 2 ? `a${2800 + i}#0` : `u${2800 + i}`)));
    c.ws.close();
  });

  test("a message's files: each path is a paste of its own before the text, and a picture is waited for until Claude Code has attached it", async () => {
    // A stand-in that reads keys as they come, as Claude Code does: a pasted path that ends .png gets its mark
    // 300 ms later (Claude Code attaches a picture a moment after the paste), and Enter prints what was pasted since
    // the last one and how many marks were up by then.
    const standIn = join(tmp, "attach-stand-in.js");
    writeFileSync(
      standIn,
      String.raw`process.stdin.setRawMode(true);
let buf = "", marks = 0, pastes = [];
process.stdin.on("data", (d) => {
  buf += d.toString();
  for (;;) {
    const end = buf.indexOf("\x1b[201~");
    if (buf.startsWith("\x1b[200~") && end > 0) {
      const p = buf.slice(6, end);
      buf = buf.slice(end + 6);
      pastes.push(p);
      if (/\.png $/.test(p)) setTimeout(() => console.log("[Image #" + ++marks + "]"), 300);
    } else if (buf.startsWith("\r")) {
      console.log("sent:" + JSON.stringify(pastes) + " marks=" + marks);
      pastes = [];
      buf = buf.slice(1);
    } else break;
  }
});
`,
    );
    const { name } = await fakeClaude("chat-files", "3f3f3f3f-3333-3333-3333-333333333333", [], [process.execPath, standIn]);
    const viewer = await socket(`/sessions/${name}/attach?cols=200&rows=40`);
    const c = await socket(`/sessions/${name}/chat`);
    await until(() => c.messages.find((m) => m.type === "history"), "history");
    const saved: string[] = [];
    const up = async (file: string) => {
      const r = await api(`/uploads?name=${encodeURIComponent(file)}`, { method: "POST", body: "x" });
      expect(r.status).toBe(201);
      saved.push(((await r.json()) as any).path);
      return saved.at(-1)!;
    };
    try {
      const [a, v, b] = [await up(`${tag}-a.png`), await up(`${tag}-v.mp4`), await up(`${tag}-b.png`)];
      c.ws.send(JSON.stringify({ type: "input", id: "f1", text: "look at these", files: [a, v, b] }));
      await until(() => c.messages.find((m) => m.type === "ack" && m.id === "f1"), "ack", 15000);
      // In order, the text last, and Enter only after both pictures' marks were up: 50 ms apart it would have
      // found none.
      await until(() => viewer.text.includes("sent:"), "the message reached the session");
      expect(viewer.text).toContain(`sent:${JSON.stringify([`${a} `, `${v} `, `${b} `, "look at these"])} marks=2`);

      // Files alone, with no words.
      c.ws.send(JSON.stringify({ type: "input", id: "f2", text: "", files: [v] }));
      await until(() => viewer.text.includes(`sent:${JSON.stringify([`${v} `, ""])} marks=2`), "a message of one file");

      // Refused, and nothing typed: what isn't a list, an 11th file, and anything that isn't a file in the uploads folder.
      const refused = async (id: string, files: unknown) => {
        c.ws.send(JSON.stringify({ type: "input", id, text: "never typed", files }));
        return (await until(() => c.messages.find((m) => m.type === "error" && m.id === id), `${id} refused`)).error;
      };
      const gone = "a file isn't in blimp's uploads folder any more: add it again";
      expect(await refused("r1", Array(11).fill(a))).toBe("at most 10 files on one message");
      expect(await refused("r2", [a, join(homeDir, "chart.html")])).toBe(gone);
      expect(await refused("r3", [join(tmp, "token")])).toBe(gone);
      expect(await refused("r4", [`${a}.missing`])).toBe(gone);
      expect(await refused("r5", [3])).toBe(gone);
      expect(await refused("r6", "nope")).toBe(gone);
      await Bun.sleep(300);
      expect(viewer.text).not.toContain("never typed");
    } finally {
      for (const p of saved) if (basename(p).startsWith(tag)) rmSync(p, { force: true });
      c.ws.close();
      viewer.ws.close();
    }
  }, 30000);

  test("input is typed as a paste plus Enter, once per id, at the viewer's size", async () => {
    const { name } = await fakeClaude("chat2", "33333333-3333-3333-3333-333333333333", []);
    const viewer = await socket(`/sessions/${name}/attach?cols=101&rows=33`);
    const c = await socket(`/sessions/${name}/chat`);
    await until(() => c.messages.find((m) => m.type === "history"), "history");
    c.ws.send(JSON.stringify({ type: "input", id: "m1", text: "hel\x1blo\nworld" }));
    await until(() => c.messages.find((m) => m.type === "ack" && m.id === "m1"), "ack");
    // ESC is stripped from the text, the paste markers wrap it, and the newline stays inside the paste.
    await until(() => viewer.text.includes("got:~[200~hello"), "pasted text reached the session");
    c.ws.send(JSON.stringify({ type: "input", id: "m1", text: "again" }));
    await until(() => c.messages.filter((m) => m.type === "ack" && m.id === "m1").length === 2, "second ack");
    await Bun.sleep(300);
    expect(viewer.text).not.toContain("again");
    // The chat client attached at the viewer's size, so the session's size is unchanged.
    type(viewer.ws, "size\r");
    await until(() => viewer.text.includes("sz=33 101"), "size unchanged");
    c.ws.close();
    viewer.ws.close();
  });

  test("answer presses the option's key while that prompt is up; a stale one is refused", async () => {
    const { name } = await fakeClaude("chat3", "44444444-4444-4444-4444-444444444444", []);
    const at = Date.now();
    mkdirSync(join(tmp, "status"), { recursive: true });
    writeFileSync(
      join(tmp, "status", `${name}.json`),
      JSON.stringify({ state: "waiting", at, sessionId: "44444444-4444-4444-4444-444444444444", event: "PermissionRequest",
        prompt: { kind: "permission", tool: "Bash", summary: "Ran `ls`", options: ["Yes", "No"], keys: ["1", "\x1b"], answerable: true } }),
    );
    const viewer = await socket(`/sessions/${name}/attach?cols=80&rows=24`);
    const c = await socket(`/sessions/${name}/chat`);
    await until(() => c.messages.find((m) => m.type === "history"), "history");
    c.ws.send(JSON.stringify({ type: "answer", id: "q1", at: at - 1, pick: 0, label: "Yes" }));
    await until(() => c.messages.find((m) => m.id === "q1"), "reply");
    expect(c.messages.find((m) => m.id === "q1")).toEqual({ type: "error", id: "q1", error: "the question changed" });
    c.ws.send(JSON.stringify({ type: "answer", id: "q0", at, pick: 0 })); // no label: not knowing what was shown, nothing is pressed
    await until(() => c.messages.find((m) => m.id === "q0"), "reply");
    expect(c.messages.find((m) => m.id === "q0")).toEqual({ type: "error", id: "q0", error: "the question changed" });
    c.ws.send(JSON.stringify({ type: "answer", id: "q2", at, pick: 0, label: "Yes" }));
    await until(() => c.messages.find((m) => m.type === "ack" && m.id === "q2"), "ack");
    await enterUntil(viewer, "got:1", "the digit reached the session");
    c.ws.close();
    viewer.ws.close();
  });

  test("an answer to options that changed under the same wait is refused", async () => {
    // The hook can fire before Claude draws its dialog: the phone first sees the fallback Yes/No, then
    // the screen's options, with the same `at`. Pick 1 was "No"; on the screen it is "Yes, and always".
    const sid = "dededede-dede-dede-dede-dededededede";
    const { name } = await fakeClaude("chat15", sid, []);
    const at = Date.now();
    mkdirSync(join(tmp, "status"), { recursive: true });
    writeFileSync(
      join(tmp, "status", `${name}.json`),
      JSON.stringify({ state: "waiting", at, sessionId: sid, event: "PermissionRequest",
        prompt: { kind: "permission", tool: "Bash", summary: "Ran `ls`", options: ["Yes", "No"], keys: ["1", "\x1b"], answerable: true } }),
    );
    const options = async () => ((await (await api("/sessions")).json()) as any[]).find((s) => s.name === name)?.prompt?.options;
    expect(await options()).toEqual(["Yes", "No"]);
    const viewer = await socket(`/sessions/${name}/attach?cols=80&rows=24`);
    type(viewer.ws, "ask\r");
    await until(async () => (await options())?.length === 3, "the options on screen", 1500);
    const c = await socket(`/sessions/${name}/chat`);
    await until(() => c.messages.find((m) => m.type === "history"), "history");
    c.ws.send(JSON.stringify({ type: "answer", id: "n1", at, pick: 1, label: "No" }));
    await until(() => c.messages.find((m) => m.id === "n1"), "reply");
    expect(c.messages.find((m) => m.id === "n1")).toEqual({ type: "error", id: "n1", error: "the question changed" });
    type(viewer.ws, "\r");
    await Bun.sleep(500);
    expect(viewer.text).not.toContain("got:2");
    c.ws.send(JSON.stringify({ type: "answer", id: "n2", at, pick: 2, label: "No" }));
    await until(() => c.messages.find((m) => m.type === "ack" && m.id === "n2"), "ack");
    await enterUntil(viewer, "got:3", "the digit for No reached the session");
    c.ws.close();
    viewer.ws.close();
  });

  test("input is refused while Claude is asking something, and typed once it isn't", async () => {
    const sid = "abababab-abab-abab-abab-abababababab";
    const { name } = await fakeClaude("chat14", sid, []);
    mkdirSync(join(tmp, "status"), { recursive: true });
    const status = join(tmp, "status", `${name}.json`);
    writeFileSync(
      status,
      JSON.stringify({ state: "waiting", at: Date.now(), sessionId: sid, event: "PermissionRequest",
        prompt: { kind: "permission", tool: "Bash", summary: "Ran `ls`", options: ["Yes", "No"], keys: ["1", "\x1b"], answerable: true } }),
    );
    const viewer = await socket(`/sessions/${name}/attach?cols=80&rows=24`);
    const c = await socket(`/sessions/${name}/chat`);
    await until(() => c.messages.find((m) => m.type === "history"), "history");
    c.ws.send(JSON.stringify({ type: "input", id: "w1", text: "typed while waiting" }));
    await until(() => c.messages.find((m) => m.id === "w1"), "reply");
    expect(c.messages.find((m) => m.id === "w1")).toEqual({ type: "error", id: "w1", error: "Claude is asking something. Answer it first." });
    type(viewer.ws, "\r");
    await Bun.sleep(500);
    expect(viewer.text).not.toContain("typed while waiting");
    // The refused id wasn't counted as typed: once the wait is over, the same id goes through.
    rmSync(status);
    c.ws.send(JSON.stringify({ type: "input", id: "w1", text: "typed while waiting" }));
    await until(() => c.messages.find((m) => m.type === "ack" && m.id === "w1"), "ack", 4000);
    await enterUntil(viewer, "typed while waiting", "the text reached the session");
    c.ws.close();
    viewer.ws.close();
  });

  test("blimpd send types a message into another session, saying which one it's from; not while it's asking", async () => {
    const sid = "cdcdcdcd-cdcd-4dcd-8dcd-cdcdcdcdcdcd";
    const { name, transcript } = await fakeClaude("send1", sid, []);
    // The list says where its conversation is, for another session to read.
    expect((await (await api("/sessions")).json()).find((s: any) => s.name === name).transcript).toBe(transcript);
    const viewer = await socket(`/sessions/${name}/attach?cols=200&rows=24`);
    const send = async (args: string[], from?: string) => {
      const p = Bun.spawn(["bun", join(import.meta.dir, "..", "src", "main.ts"), "send", ...args], { env: { ...env, ZMX_SESSION: from }, stdout: "pipe", stderr: "pipe" });
      return { code: await p.exited, out: await new Response(p.stdout).text(), err: await new Response(p.stderr).text() };
    };
    const ok = await send([name, "hello", "there"], "blimp-other");
    expect([ok.code, ok.out.trim()]).toEqual([0, `sent to ${name}`]);
    await enterUntil(viewer, "hello there", "the message reached the session");
    expect(viewer.text).toContain(`[from blimp session blimp-other; reply with: blimpd send blimp-other "<message>"]`);
    // Not while Claude asks something, as from the phone.
    mkdirSync(join(tmp, "status"), { recursive: true });
    const status = join(tmp, "status", `${name}.json`);
    writeFileSync(status, JSON.stringify({ state: "waiting", at: Date.now(), sessionId: sid, event: "PermissionRequest",
      prompt: { kind: "permission", tool: "Bash", summary: "Ran `ls`", options: ["Yes", "No"], keys: ["1", "\x1b"], answerable: true } }));
    const busy = await send([name, "not now"]);
    expect([busy.code, busy.err.trim()]).toEqual([1, "blimpd send: Claude is asking something. Answer it first."]);
    rmSync(status);
    const none = await send([`${tag}-nope`, "hi"]);
    expect([none.code, none.err.trim()]).toEqual([1, `blimpd send: no session named ${tag}-nope`]);
    viewer.ws.close();
  });

  test("input's paste and its Enter go in one write: a question that starts as the paste lands can't leave it in Claude's box", async () => {
    // The stand-in starts waiting as soon as it reads the paste's first line. The Enter came with the
    // paste, so the whole message is sent anyway, as Claude would have taken it before asking.
    const sid = "efefefef-efef-efef-efef-efefefefefef";
    mkdirSync(join(tmp, "status"), { recursive: true });
    const status = join(tmp, "status", `${tag}-chat16.json`);
    const wait = JSON.stringify({ state: "waiting", at: Date.now() + 60_000, sessionId: sid, event: "PermissionRequest",
      prompt: { kind: "permission", tool: "Bash", summary: "Ran `ls`", options: ["Yes", "No"], keys: ["1", "\x1b"], answerable: true } });
    const name = await shSession("chat16", ["env", `WAIT_FILE=${status}`, `WAIT_JSON=${wait}`, "sh", "-c", LOOP]);
    const pid = parseZmxList(zmx("list").stdout.toString()).find((s) => s.name === name)!.pid;
    mkdirSync(join(claudeDir, "sessions"), { recursive: true });
    mkdirSync(join(claudeDir, "projects", "p"), { recursive: true });
    writeFileSync(join(claudeDir, "projects", "p", `${sid}.jsonl`), "");
    writeFileSync(join(claudeDir, "sessions", `${pid}.json`), JSON.stringify({ sessionId: sid, cwd: tmp, status: "idle" }));
    const viewer = await socket(`/sessions/${name}/attach?cols=80&rows=24`);
    const c = await socket(`/sessions/${name}/chat`);
    await until(() => c.messages.find((m) => m.type === "history"), "history");
    c.ws.send(JSON.stringify({ type: "input", id: "e1", text: "wait-now\nrest of it" }));
    await until(() => c.messages.find((m) => m.id === "e1"), "reply");
    expect(c.messages.find((m) => m.id === "e1")).toEqual({ type: "ack", id: "e1" });
    // The paste's last line, with no Enter from the viewer.
    await until(() => viewer.text.includes("got:~[200~wait-now") && viewer.text.includes("got:rest of it~[201~"), "the whole message");
    c.ws.close();
    viewer.ws.close();
  });

  test("interrupt sends Esc", async () => {
    const { name } = await fakeClaude("chat4", "55555555-5555-5555-5555-555555555555", []);
    const viewer = await socket(`/sessions/${name}/attach?cols=80&rows=24`);
    const c = await socket(`/sessions/${name}/chat`);
    await until(() => c.messages.find((m) => m.type === "history"), "history");
    c.ws.send(JSON.stringify({ type: "interrupt", id: "i1" }));
    await until(() => c.messages.find((m) => m.type === "ack" && m.id === "i1"), "ack");
    await enterUntil(viewer, "got:~", "Esc reached the session");
    c.ws.close();
    viewer.ws.close();
  });

  test("a session that isn't Claude is unreadable and takes no input; an ended one closes with 4000", async () => {
    const name = await shSession("chat5");
    const c = await socket(`/sessions/${name}/chat`);
    await until(() => c.messages.find((m) => m.type === "unreadable"), "unreadable");
    c.ws.send(JSON.stringify({ type: "input", id: "x", text: "ls" }));
    await until(() => c.messages.find((m) => m.id === "x"), "reply");
    expect(c.messages.find((m) => m.id === "x").type).toBe("error");
    zmx("kill", name);
    await until(() => c.closed, "socket to close", 5000);
    expect(c.closed?.code).toBe(4000);
  });

  test("a transcript that doesn't exist yet starts as an empty history, then its messages are appended", async () => {
    const sid = "66666666-6666-6666-6666-666666666666";
    const { transcript, name } = await fakeClaude("chat6", sid, [user("u1", "first")]);
    rmSync(transcript);
    const c = await socket(`/sessions/${name}/chat`);
    await until(() => c.messages.find((m) => m.type === "history"), "history");
    expect(c.messages.find((m) => m.type === "history").messages).toEqual([]);
    expect(c.messages.some((m) => m.type === "unreadable")).toBe(false);
    writeFileSync(transcript, user("u1", "first"));
    await until(() => c.messages.find((m) => m.type === "append"), "append", 4000);
    expect(c.messages.find((m) => m.type === "append").messages.map((m: any) => m.text)).toEqual(["first"]);
    c.ws.close();
  });

  test("two inputs sent back to back are typed one after the other", async () => {
    const { name } = await fakeClaude("chat7", "77777777-7777-7777-7777-777777777777", []);
    const viewer = await socket(`/sessions/${name}/attach?cols=80&rows=24`);
    const c = await socket(`/sessions/${name}/chat`);
    await until(() => c.messages.find((m) => m.type === "history"), "history");
    c.ws.send(JSON.stringify({ type: "input", id: "a", text: "one" }));
    c.ws.send(JSON.stringify({ type: "input", id: "b", text: "two" }));
    await until(() => c.messages.filter((m) => m.type === "ack").length === 2, "both acks");
    await until(() => viewer.text.includes("got:~[200~one~[201~") && viewer.text.includes("got:~[200~two~[201~"), "two separate lines");
    c.ws.close();
    viewer.ws.close();
  });

  test("a repeated interrupt id types one Esc", async () => {
    const { name } = await fakeClaude("chat8", "88888888-8888-8888-8888-888888888888", []);
    const viewer = await socket(`/sessions/${name}/attach?cols=80&rows=24`);
    const c = await socket(`/sessions/${name}/chat`);
    await until(() => c.messages.find((m) => m.type === "history"), "history");
    c.ws.send(JSON.stringify({ type: "interrupt", id: "i1" }));
    c.ws.send(JSON.stringify({ type: "interrupt", id: "i1" }));
    await until(() => c.messages.filter((m) => m.type === "ack" && m.id === "i1").length === 2, "both acks");
    await enterUntil(viewer, "got:~", "Esc reached the session");
    await Bun.sleep(300);
    expect(viewer.text).not.toContain("got:~~");
    c.ws.close();
    viewer.ws.close();
  });

  test("control characters are taken out of input: ctrl+\\ doesn't detach the chat client, ctrl+C isn't pressed", async () => {
    const { name } = await fakeClaude("chat11", "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa", []);
    const viewer = await socket(`/sessions/${name}/attach?cols=80&rows=24`);
    const c = await socket(`/sessions/${name}/chat`);
    await until(() => c.messages.find((m) => m.type === "history"), "history");
    c.ws.send(JSON.stringify({ type: "input", id: "k1", text: "a\x1cb\x03c\x7f\x9b\x00d\te\r\nf\rg" }));
    await until(() => c.messages.find((m) => m.type === "ack" && m.id === "k1"), "ack");
    // \r\n and a lone \r are newlines, so they stay inside the paste; tab stays.
    await until(() => viewer.text.includes("got:~[200~abcd\te") && viewer.text.includes("got:f") && viewer.text.includes("got:g~[201~"), "the text without them");
    await Bun.sleep(300);
    expect(clients(name)).toBe(2); // the viewer and the chat client
    c.ws.send(JSON.stringify({ type: "input", id: "k2", text: "still here" }));
    await until(() => viewer.text.includes("got:~[200~still here~[201~"), "the next input through the same client");
    expect(clients(name)).toBe(2);
    c.ws.close();
    viewer.ws.close();
  });

  test("input sent just before the socket closes is still typed", async () => {
    const { name } = await fakeClaude("chat12", "bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb", []);
    const viewer = await socket(`/sessions/${name}/attach?cols=80&rows=24`);
    const c = await socket(`/sessions/${name}/chat`);
    await until(() => c.messages.find((m) => m.type === "history"), "history");
    c.ws.send(JSON.stringify({ type: "input", id: "z1", text: "last words" }));
    c.ws.close();
    await until(() => viewer.text.includes("got:~[200~last words~[201~"), "the line reached the session");
    await until(() => clients(name) === 1, "the chat client to go");
    viewer.ws.close();
  });

  test("a Stop queued behind an input when the socket closes is still sent", async () => {
    // The phone's link drops right after Stop: the input is still being typed (a new client waits for
    // zmx to attach it), so Stop waits its turn, and the socket closes before it starts.
    const { name } = await fakeClaude("chat17", "bdbdbdbd-bdbd-bdbd-bdbd-bdbdbdbdbdbd", []);
    const viewer = await socket(`/sessions/${name}/attach?cols=80&rows=24`);
    const c = await socket(`/sessions/${name}/chat`);
    await until(() => c.messages.find((m) => m.type === "history"), "history");
    c.ws.send(JSON.stringify({ type: "input", id: "q1", text: "before stop" }));
    c.ws.send(JSON.stringify({ type: "interrupt", id: "q2" }));
    c.ws.close();
    await until(() => viewer.text.includes("got:~[200~before stop~[201~"), "the input reached the session");
    await enterUntil(viewer, "got:~\r", "Stop's Esc reached the session");
    await until(() => clients(name) === 1, "the chat client to go");
    viewer.ws.close();
  });

  test("the same input id sent on two sockets at once is typed once", async () => {
    const { name } = await fakeClaude("chat13", "cccccccc-cccc-cccc-cccc-cccccccccccc", []);
    const viewer = await socket(`/sessions/${name}/attach?cols=80&rows=24`);
    const c1 = await socket(`/sessions/${name}/chat`);
    const c2 = await socket(`/sessions/${name}/chat`);
    await until(() => c1.messages.find((m) => m.type === "history") && c2.messages.find((m) => m.type === "history"), "history");
    c1.ws.send(JSON.stringify({ type: "input", id: "d1", text: "only once" }));
    c2.ws.send(JSON.stringify({ type: "input", id: "d1", text: "only once" }));
    await until(() => c1.messages.find((m) => m.type === "ack") && c2.messages.find((m) => m.type === "ack"), "both acks");
    await until(() => viewer.text.includes("got:~[200~only once~[201~"), "the line reached the session");
    await Bun.sleep(300);
    expect(viewer.text.split("~[200~only once").length - 1).toBe(1); // as the stand-in prints it, not the echo
    c1.ws.close();
    c2.ws.close();
    viewer.ws.close();
  });

  test("a permission prompt's options come from the screen, even when the hook fires before it's drawn", async () => {
    const name = await shSession("chat9");
    const at = Date.now();
    mkdirSync(join(tmp, "status"), { recursive: true });
    writeFileSync(
      join(tmp, "status", `${name}.json`),
      JSON.stringify({ state: "waiting", at, event: "PermissionRequest",
        prompt: { kind: "permission", tool: "Bash", summary: "Ran `ls`", options: ["Yes", "No"], keys: ["1", "\x1b"], answerable: true } }),
    );
    const options = async () => ((await (await api("/sessions")).json()) as any[]).find((s) => s.name === name)?.prompt?.options;
    expect(await options()).toEqual(["Yes", "No"]); // nothing on screen yet
    const viewer = await socket(`/sessions/${name}/attach?cols=80&rows=24`);
    type(viewer.ws, "printf 'Do you want to proceed?\\n 1. Yes\\n 2. Yes, and always\\n 3. No\\n'\r");
    await until(async () => (await options())?.length === 3, "the options on screen", 1500);
    expect(await options()).toEqual(["Yes", "Yes, and always", "No"]);
    viewer.ws.close();
  });

  // A stand-in for Claude's question dialog (ios/e2e/fake-ask.ts), waiting on it as the hook would say.
  async function fakeAsk(suffix: string, sessionId: string, questions: object[]) {
    const dir = join(tmp, `ask-${suffix}`);
    mkdirSync(dir, { recursive: true });
    mkdirSync(join(tmp, "status"), { recursive: true });
    const status = join(tmp, "status", `${tag}-${suffix}.json`);
    const cfg = { questions, keys: join(dir, "keys"), answers: join(dir, "answers.json"), status, sessionId };
    writeFileSync(join(dir, "cfg.json"), JSON.stringify(cfg));
    writeFileSync(cfg.keys, "");
    const name = await shSession(suffix, [process.execPath, join(import.meta.dir, "..", "ios", "e2e", "fake-ask.ts"), join(dir, "cfg.json")]);
    const pid = parseZmxList(zmx("list").stdout.toString()).find((s) => s.name === name)!.pid;
    mkdirSync(join(claudeDir, "sessions"), { recursive: true });
    mkdirSync(join(claudeDir, "projects", "p"), { recursive: true });
    writeFileSync(join(claudeDir, "projects", "p", `${sessionId}.jsonl`), "");
    writeFileSync(join(claudeDir, "sessions", `${pid}.json`), JSON.stringify({ sessionId, cwd: tmp, status: "idle" }));
    const at = Date.now();
    const prompt = promptFromHook({ hook_event_name: "PermissionRequest", tool_name: "AskUserQuestion", tool_input: { questions } });
    writeFileSync(status, JSON.stringify({ state: "waiting", at, sessionId, event: "PermissionRequest", prompt }));
    await until(() => zmx("history", name).stdout.toString().includes("Chat about this"), "the dialog on screen");
    return { name, at, cfg };
  }
  const QS = [
    { question: "Which database?", header: "Database", multiSelect: false, options: [{ label: "Postgres", description: "a server" }, { label: "SQLite", description: "a file" }] },
    { question: "Which checks should run?", header: "Checks", multiSelect: true, options: [{ label: "Lint" }, { label: "Unit tests" }, { label: "E2E" }] },
  ];

  test("answer with answers types every question's keys, each after the screen shows its place", async () => {
    const { name, at, cfg } = await fakeAsk("ask1", "a5a5a5a5-a5a5-a5a5-a5a5-a5a5a5a5a5a5", QS);
    const c = await socket(`/sessions/${name}/chat`);
    await until(() => c.messages.find((m) => m.type === "history"), "history");
    const answers = [{ picks: [1] }, { picks: [0, 2], text: "smoke\x1b[A test" }];
    c.ws.send(JSON.stringify({ type: "answer", id: "x0", at, answers, labels: [["Postgres"], ["Lint", "E2E"]] }));
    await until(() => c.messages.find((m) => m.id === "x0"), "reply");
    expect(c.messages.find((m) => m.id === "x0")).toEqual({ type: "error", id: "x0", error: "the question changed" });
    c.ws.send(JSON.stringify({ type: "answer", id: "x1", at, answers, labels: [["SQLite"], ["Lint", "E2E"]] }));
    await until(() => c.messages.find((m) => m.id === "x1"), "reply", 15000);
    expect(c.messages.find((m) => m.id === "x1")).toEqual({ type: "ack", id: "x1" });
    await until(() => existsSync(cfg.answers), "the answers");
    expect(JSON.parse(readFileSync(cfg.answers, "utf8"))).toEqual({ "Which database?": "SQLite", "Which checks should run?": "Lint, E2E, smoke[A test" });
    // What real Claude needs (the probe): a digit picks and moves on; digits tick, ↓ to the text row, the
    // paste, ↓ to Submit, Enter; 1 on the review screen.
    expect(readFileSync(cfg.keys, "utf8")).toBe("2" + "1" + "3" + "\x1b[B".repeat(3) + "\x1b[200~smoke[A test\x1b[201~" + "\x1b[B" + "\r" + "1");
    c.ws.close();
  }, 20000);

  test("an answer stops, typing nothing more, when the screen isn't where it expects", async () => {
    const { name, at, cfg } = await fakeAsk("ask2", "a6a6a6a6-a6a6-a6a6-a6a6-a6a6a6a6a6a6", [QS[1], QS[0]]);
    const viewer = await socket(`/sessions/${name}/attach?cols=100&rows=30`);
    type(viewer.ws, "1"); // someone on the Mac ticked Lint
    await until(() => zmx("history", name).stdout.toString().includes("[✔] Lint"), "the tick on screen");
    const c = await socket(`/sessions/${name}/chat`);
    await until(() => c.messages.find((m) => m.type === "history"), "history");
    c.ws.send(JSON.stringify({ type: "answer", id: "y1", at, answers: [{ picks: [1] }, { picks: [0] }], labels: [["Unit tests"], ["Postgres"]] }));
    await until(() => c.messages.find((m) => m.id === "y1"), "reply", 10000);
    expect(c.messages.find((m) => m.id === "y1")).toEqual({ type: "error", id: "y1", error: "stopped: Claude's screen didn't show question 1 as expected. Finish it on the Mac." });
    expect(readFileSync(cfg.keys, "utf8")).toBe("1"); // only the viewer's
    c.ws.close();
    viewer.ws.close();
  }, 20000);

  test("a pick for a question with previews moves the cursor there, then presses Enter, even after the Mac moved it", async () => {
    const preview = (l: string) => `+-----+\n| ${l} |\n+-----+`;
    const qs = [{ question: "Pick a layout?", header: "Layout", multiSelect: false, options: ["Alpha", "Beta", "Gamma"].map((label) => ({ label, preview: preview(label) })) }];
    const { name, at, cfg } = await fakeAsk("ask3", "a7a7a7a7-a7a7-a7a7-a7a7-a7a7a7a7a7a7", qs);
    const viewer = await socket(`/sessions/${name}/attach?cols=100&rows=30`);
    type(viewer.ws, "3"); // someone on the Mac looked at Gamma's preview
    await until(() => zmx("history", name).stdout.toString().includes("❯ 3. Gamma"), "the cursor on Gamma");
    const c = await socket(`/sessions/${name}/chat`);
    await until(() => c.messages.find((m) => m.type === "history"), "history");
    c.ws.send(JSON.stringify({ type: "answer", id: "v1", at, pick: 1, label: "Beta" }));
    await until(() => c.messages.find((m) => m.id === "v1"), "reply", 10000);
    expect(c.messages.find((m) => m.id === "v1")).toEqual({ type: "ack", id: "v1" });
    await until(() => existsSync(cfg.answers), "the answers");
    expect(JSON.parse(readFileSync(cfg.answers, "utf8"))).toEqual({ "Pick a layout?": "Beta" });
    expect(readFileSync(cfg.keys, "utf8")).toBe("3" + "2" + "\r");
    c.ws.close();
    viewer.ws.close();
  }, 20000);

  test("interrupt with at dismisses that question with Esc, and only while it's up", async () => {
    const { name, at, cfg } = await fakeAsk("ask4", "a8a8a8a8-a8a8-a8a8-a8a8-a8a8a8a8a8a8", [QS[0]]);
    const c = await socket(`/sessions/${name}/chat`);
    await until(() => c.messages.find((m) => m.type === "history"), "history");
    c.ws.send(JSON.stringify({ type: "interrupt", id: "d0", at: at - 1 }));
    await until(() => c.messages.find((m) => m.id === "d0"), "reply");
    expect(c.messages.find((m) => m.id === "d0")).toEqual({ type: "error", id: "d0", error: "the question changed" });
    c.ws.send(JSON.stringify({ type: "interrupt", id: "d1", at }));
    await until(() => c.messages.find((m) => m.id === "d1"), "reply", 10000);
    expect(c.messages.find((m) => m.id === "d1")).toEqual({ type: "ack", id: "d1" });
    await until(() => zmx("history", name).stdout.toString().includes("User declined to answer questions"), "the dialog dismissed");
    expect(readFileSync(cfg.keys, "utf8").replace("\x1b[200~\x1b[201~", "")).toBe("\x1b"); // a fresh client's Esc goes after an empty paste
    c.ws.send(JSON.stringify({ type: "interrupt", id: "d2", at })); // dismissed already: no Esc for Claude's work
    await until(() => c.messages.find((m) => m.id === "d2"), "reply");
    expect(c.messages.find((m) => m.id === "d2")).toEqual({ type: "error", id: "d2", error: "the question changed" });
    c.ws.close();
  }, 20000);

  // A stand-in for Claude's folder trust question (ios/e2e/fake-trust.ts): Claude Code just started in a new
  // folder, with no status file yet. Yes makes it write one, as Claude does; No ends it.
  async function fakeTrust(suffix: string, sessionId: string) {
    const dir = join(tmp, `trust-${suffix}`);
    mkdirSync(dir, { recursive: true });
    const cfg = { folder: dir, keys: join(dir, "keys"), claudeDir, sessionId };
    writeFileSync(join(dir, "cfg.json"), JSON.stringify(cfg));
    writeFileSync(cfg.keys, "");
    // Started as Claude Code (blimpd's record of kinds), so its screen is read until it has a conversation.
    const memo = join(tmp, "session-kinds.json");
    writeFileSync(memo, JSON.stringify({ ...(existsSync(memo) ? JSON.parse(readFileSync(memo, "utf8")) : {}), [`${tag}-${suffix}`]: "claude" }));
    const name = await shSession(suffix, [process.execPath, join(import.meta.dir, "..", "ios", "e2e", "fake-trust.ts"), join(dir, "cfg.json")]);
    await until(() => zmx("history", name).stdout.toString().includes("Enter to confirm"), "the question on screen");
    return { name, cfg };
  }
  const listed = async (name: string) => ((await (await api("/sessions")).json()) as any[]).find((s) => s.name === name);

  test("Claude's folder trust question is a prompt; Yes through the chat is ↓ then Enter, each once the screen shows its place", async () => {
    const sid = "c1c1c1c1-c1c1-c1c1-c1c1-c1c1c1c1c1c1";
    const { name, cfg } = await fakeTrust("trust1", sid);
    const s = await until(async () => ((await listed(name))?.prompt ? listed(name) : undefined), "the trust prompt", 10000);
    expect(s.state).toBe("waiting");
    expect(s.sessionId).toBeUndefined();
    expect(s.prompt).toEqual({ kind: "trust", folder: cfg.folder, options: ["Yes, I trust this folder", "No, exit"], answerable: true, at: s.created * 1000 });
    expect(s.stateSince).toBe(s.created * 1000);

    const c = await socket(`/sessions/${name}/chat`);
    // No conversation yet: an empty one, as for a new session
    await until(() => c.messages.find((m) => m.type === "history"), "history");
    expect(c.messages.find((m) => m.type === "history").messages).toEqual([]);
    c.ws.send(JSON.stringify({ type: "input", id: "t0", text: "hello" }));
    await until(() => c.messages.find((m) => m.id === "t0"), "reply");
    expect(c.messages.find((m) => m.id === "t0")).toEqual({ type: "error", id: "t0", error: "Claude is asking something. Answer it first." });
    c.ws.send(JSON.stringify({ type: "interrupt", id: "t00" })); // Esc would end Claude here
    await until(() => c.messages.find((m) => m.id === "t00"), "reply");
    expect(c.messages.find((m) => m.id === "t00")).toEqual({ type: "error", id: "t00", error: "open this session on the Mac" });
    c.ws.send(JSON.stringify({ type: "answer", id: "t1", at: s.prompt.at, pick: 0, label: "No, exit" }));
    await until(() => c.messages.find((m) => m.id === "t1"), "reply");
    expect(c.messages.find((m) => m.id === "t1")).toEqual({ type: "error", id: "t1", error: "the question changed" });
    c.ws.send(JSON.stringify({ type: "answer", id: "t2", at: s.prompt.at, pick: 0, label: "Yes, I trust this folder" }));
    await until(() => c.messages.find((m) => m.id === "t2"), "reply", 10000);
    expect(c.messages.find((m) => m.id === "t2")).toEqual({ type: "ack", id: "t2" });
    // The empty paste a new zmx client sends before an ESC (chatsocket.ts), then ↓ and Enter
    expect(readFileSync(cfg.keys, "utf8")).toBe("\x1b[200~\x1b[201~" + "\x1b[B" + "\r");

    // Claude starts: its status file names the conversation, and the chat goes on as for any new session.
    const after = await until(async () => ((await listed(name))?.sessionId ? listed(name) : undefined), "the session id", 3000);
    expect(after.prompt).toBeUndefined();
    expect(after.state).toBe("done");
    await until(() => c.messages.some((m) => m.type === "reset"), "reset", 4000);
    await until(() => c.messages.filter((m) => m.type === "history").length === 2, "the conversation's history");
    expect(c.messages.at(-1)).toEqual({ type: "history", messages: [] });
    c.ws.close();
  }, 20000);

  test("a trust answer stops, typing nothing, when the cursor isn't where it expects; No is Enter", async () => {
    const { name, cfg } = await fakeTrust("trust2", "c2c2c2c2-c2c2-c2c2-c2c2-c2c2c2c2c2c2");
    const s = await until(async () => ((await listed(name))?.prompt ? listed(name) : undefined), "the trust prompt", 10000);
    // Someone on the Mac moved the cursor to Yes (again until it shows: zmx can drop a new client's first ESC)
    const viewer = await socket(`/sessions/${name}/attach?cols=120&rows=36`);
    await until(() => (type(viewer.ws, "\x1b[B"), zmx("history", name).stdout.toString().includes("❯ Yes")), "the cursor on Yes");
    const typed = await settled(cfg.keys);
    const c = await socket(`/sessions/${name}/chat`);
    await until(() => c.messages.find((m) => m.type === "history"), "history");
    c.ws.send(JSON.stringify({ type: "answer", id: "u1", at: s.prompt.at, pick: 1, label: "No, exit" }));
    await until(() => c.messages.find((m) => m.id === "u1"), "reply", 10000);
    expect(c.messages.find((m) => m.id === "u1")).toEqual({ type: "error", id: "u1", error: "stopped: Claude's screen didn't show the folder trust question as expected. Finish it on the Mac." });
    expect(readFileSync(cfg.keys, "utf8")).toBe(typed);

    await until(() => (type(viewer.ws, "\x1b[A"), zmx("history", name).stdout.toString().includes("❯ No")), "the cursor back on No");
    const before = (await settled(cfg.keys)).length;
    c.ws.send(JSON.stringify({ type: "answer", id: "u2", at: s.prompt.at, pick: 1, label: "No, exit" }));
    await until(() => c.messages.find((m) => m.id === "u2"), "reply", 10000);
    expect(c.messages.find((m) => m.id === "u2")).toEqual({ type: "ack", id: "u2" });
    expect(readFileSync(cfg.keys, "utf8").slice(before)).toBe("\r");
    // No ends Claude, and the session with it
    await until(() => c.closed?.code === 4000, "the chat to close as ended", 5000);
    viewer.ws.close();
  }, 20000);

  test("404 for an unknown session", async () => {
    expect((await api(`/sessions/${tag}-none/chat?token=${token}`)).status).toBe(404);
  });

  // POST /sessions/<name>/answer: the chat socket's answer, interrupt and a deny with a reason, over HTTP.
  const answerOver = (name: string, body: unknown) =>
    api(`/sessions/${name}/answer`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });

  test("POST /answer presses a permission's key while that prompt is up, once per id; a stale at is 409 with the reason", async () => {
    const sid = "f1f1f1f1-f1f1-f1f1-f1f1-f1f1f1f1f1f1";
    const { name } = await fakeClaude("http1", sid, []);
    const at = Date.now();
    mkdirSync(join(tmp, "status"), { recursive: true });
    const prompt = promptFromHook({ hook_event_name: "PermissionRequest", tool_name: "Bash", tool_input: { command: "git push --force origin main" }, cwd: tmp });
    writeFileSync(join(tmp, "status", `${name}.json`), JSON.stringify({ state: "waiting", at, sessionId: sid, event: "PermissionRequest", prompt }));
    // The session list says what it would run, and that it's risky.
    expect((await listed(name)).prompt).toMatchObject({ kind: "permission", input: "git push --force origin main", risky: true, options: ["Yes", "No"], at });
    const viewer = await socket(`/sessions/${name}/attach?cols=80&rows=24`);
    const stale = await answerOver(name, { at: at - 1, pick: 0, label: "Yes" });
    expect([stale.status, await stale.json()]).toEqual([409, { error: "the question changed" }]);
    const unlabeled = await answerOver(name, { at, pick: 0 });
    expect([unlabeled.status, await unlabeled.json()]).toEqual([409, { error: "the question changed" }]);
    const ok = await answerOver(name, { id: "h1", at, pick: 0, label: "Yes" });
    expect([ok.status, await ok.json()]).toEqual([200, { id: "h1" }]);
    await enterUntil(viewer, "got:1", "the digit reached the session");
    // The same id again (a retry): answered, nothing typed, so the next line has no 1 in front.
    expect((await answerOver(name, { id: "h1", at, pick: 0, label: "Yes" })).status).toBe(200);
    type(viewer.ws, "x\r");
    await until(() => /got:1?x/.test(viewer.text), "the viewer's line");
    expect(viewer.text).toContain("got:x");
    viewer.ws.close();
  }, 20000);

  test("POST /answer with answers types the same keys as the chat socket's answer", async () => {
    const { name, at, cfg } = await fakeAsk("http2", "f2f2f2f2-f2f2-f2f2-f2f2-f2f2f2f2f2f2", QS);
    const answers = [{ picks: [1] }, { picks: [0, 2], text: "smoke\x1b[A test" }];
    const wrong = await answerOver(name, { at, answers, labels: [["Postgres"], ["Lint", "E2E"]] });
    expect([wrong.status, await wrong.json()]).toEqual([409, { error: "the question changed" }]);
    const r = await answerOver(name, { id: "h2", at, answers, labels: [["SQLite"], ["Lint", "E2E"]] });
    expect([r.status, await r.json()]).toEqual([200, { id: "h2" }]);
    await until(() => existsSync(cfg.answers), "the answers");
    expect(JSON.parse(readFileSync(cfg.answers, "utf8"))).toEqual({ "Which database?": "SQLite", "Which checks should run?": "Lint, E2E, smoke[A test" });
    expect(readFileSync(cfg.keys, "utf8")).toBe("2" + "1" + "3" + "\x1b[B".repeat(3) + "\x1b[200~smoke[A test\x1b[201~" + "\x1b[B" + "\r" + "1");
  }, 20000);

  test("POST /answer with stop: true sends Esc; with at, only while that prompt is up", async () => {
    const { name, at, cfg } = await fakeAsk("http3", "f3f3f3f3-f3f3-f3f3-f3f3-f3f3f3f3f3f3", [QS[0]]);
    const stale = await answerOver(name, { stop: true, at: at - 1 });
    expect([stale.status, await stale.json()]).toEqual([409, { error: "the question changed" }]);
    expect(readFileSync(cfg.keys, "utf8")).toBe("");
    expect((await answerOver(name, { stop: true, at })).status).toBe(200);
    await until(() => zmx("history", name).stdout.toString().includes("User declined to answer questions"), "the dialog dismissed");
    expect(readFileSync(cfg.keys, "utf8").replace("\x1b[200~\x1b[201~", "")).toBe("\x1b");
  }, 20000);

  test("POST /answer with deny: Esc, then the reason typed as a message once Claude stops asking", async () => {
    const { name, at, cfg } = await fakeAsk("http4", "f4f4f4f4-f4f4-f4f4-f4f4-f4f4f4f4f4f4", [QS[0]]);
    const stale = await answerOver(name, { deny: true, at: at - 1, text: "no" });
    expect([stale.status, await stale.json()]).toEqual([409, { error: "the question changed" }]);
    const empty = await answerOver(name, { deny: true, at, text: " \x1b " });
    expect([empty.status, await empty.json()]).toEqual([400, { error: "text must be some text, at most 100 000 characters" }]);
    const noAt = await answerOver(name, { deny: true, text: "no" });
    expect([noAt.status, await noAt.json()]).toEqual([400, { error: "a deny needs the prompt's at" }]);
    expect(readFileSync(cfg.keys, "utf8")).toBe("");
    const r = await answerOver(name, { deny: true, at, text: "use staging\x1b instead" });
    expect(r.status).toBe(200);
    // The empty paste a fresh client sends before an Esc, the Esc, then the reason as a paste and Enter.
    await until(() => readFileSync(cfg.keys, "utf8").endsWith("\r"), "the Enter");
    expect(readFileSync(cfg.keys, "utf8")).toBe("\x1b[200~\x1b[201~" + "\x1b" + "\x1b[200~use staging instead\x1b[201~" + "\r");
    expect((await listed(name)).state).not.toBe("waiting");
  }, 20000);

  test("POST /answer: 404 for an unknown session, 409 for one without Claude, 400 for a body that isn't an answer", async () => {
    expect((await answerOver(`${tag}-none`, { stop: true })).status).toBe(404);
    const name = await shSession("http5");
    const shell = await answerOver(name, { stop: true });
    expect([shell.status, await shell.json()]).toEqual([409, { error: "open this session on the Mac" }]);
    expect((await answerOver(name, [])).status).toBe(400);
    // Not a pick, answers, stop or deny: a client's mistake, not a question that changed.
    for (const body of [{}, { at: 1 }, { stop: "yes" }, { at: 1, pick: "0", label: "Yes" }, { foo: 1 }]) {
      const r = await answerOver(name, body);
      expect([body, r.status, await r.json()]).toEqual([body, 400, { error: "expected an answer: pick, answers, stop or deny" }]);
    }
    expect((await answerOver(name, { id: 5, stop: true })).status).toBe(400);
  });
  test("blimpd overview lists a project's sessions with their state, and what a waiting one asks, numbered", async () => {
    const sid = "0e0e0e0e-0e0e-4e0e-8e0e-0e0e0e0e0e0e";
    const { name } = await fakeClaude("ov1", sid, [user("u1", "fix the login"), said("a1", "fixed")]);
    mkdirSync(join(tmp, "status"), { recursive: true });
    const status = join(tmp, "status", `${name}.json`);
    const prompt = promptFromHook({ hook_event_name: "PermissionRequest", tool_name: "Bash", tool_input: { command: "ls" }, cwd: tmp });
    writeFileSync(status, JSON.stringify({ state: "waiting", at: Date.now(), sessionId: sid, event: "PermissionRequest", prompt }));
    await until(async () => (await listed(name))?.prompt?.options?.length === 2, "the prompt's options");
    const r = await cli(["overview"]);
    expect(r.code).toBe(0);
    expect(r.out).toContain(`  ${name}  "fix the login"  needs you, `);
    expect(r.out).toContain("    asks: Bash: ");
    expect(r.out).toContain("| options: 1. Yes  2. No");
    rmSync(status);
  }, 20000);

  test("blimpd read prints a session's latest messages, and a past conversation's by its id", async () => {
    const sid = "0f0f0f0f-0f0f-4f0f-8f0f-0f0f0f0f0f0f";
    const { name } = await fakeClaude("read1", sid, [user("u1", "one"), said("a1", "two"), user("u2", "three")]);
    expect(await cli(["read", name, "--last", "2"])).toEqual({ code: 0, out: "claude: two\n\nyou: three", err: "" });
    expect((await cli(["read", sid])).out).toBe("you: one\n\nclaude: two\n\nyou: three");
    expect(await cli(["read", `${tag}-nope`])).toMatchObject({ code: 1, err: `blimpd read: no session named ${tag}-nope` });
    expect((await cli(["read", name, "--last", "0"])).code).toBe(1);
  }, 20000);

  test("blimpd answer picks a waiting session's option by its number, as the phone does; not when nothing is asked", async () => {
    const sid = "0d0d0d0d-0d0d-4d0d-8d0d-0d0d0d0d0d0d";
    const { name } = await fakeClaude("ans1", sid, []);
    const viewer = await socket(`/sessions/${name}/attach?cols=80&rows=24`);
    expect(await cli(["answer", name, "1"])).toMatchObject({ code: 1, err: `blimpd answer: ${name} isn't asking anything` });
    mkdirSync(join(tmp, "status"), { recursive: true });
    const status = join(tmp, "status", `${name}.json`);
    const prompt = promptFromHook({ hook_event_name: "PermissionRequest", tool_name: "Bash", tool_input: { command: "ls" }, cwd: tmp });
    writeFileSync(status, JSON.stringify({ state: "waiting", at: Date.now(), sessionId: sid, event: "PermissionRequest", prompt }));
    await until(async () => (await listed(name))?.prompt?.options?.length === 2, "the prompt's options");
    expect(await cli(["answer", name, "3"])).toMatchObject({ code: 1, err: `blimpd answer: ${name}'s question has no option 3` });
    expect(await cli(["answer", name, "x"])).toMatchObject({ code: 1, err: "blimpd answer: usage: blimpd answer <session> <option number> [--job <reason>]" });
    expect(await cli(["answer", name, "1", "--job", "unblock it"], { ZMX_SESSION: "assistant" })).toMatchObject({ code: 0, out: `answered ${name}: Yes` });
    expect((await listed(name)).job).toMatchObject({ reason: "unblock it" });
    await enterUntil(viewer, "got:1", "the digit reached the session");
    rmSync(status);
    viewer.ws.close();
  }, 20000);

  test("POST /assistant/jobs makes a session one of the assistant's jobs, shown in the session list", async () => {
    const { name } = await fakeClaude("job1", "1a1a1a1a-1a1a-4a1a-8a1a-1a1a1a1a1a1a", []);
    const post = (body: unknown) => api("/assistant/jobs", { method: "POST", body: JSON.stringify(body) });
    expect((await post({ session: name, reason: "fix  the\x1b tests" })).status).toBe(204);
    expect((await listed(name)).job).toMatchObject({ reason: "fix the tests" });
    expect(statSync(join(tmp, "assistant-jobs.json")).mode & 0o777).toBe(0o600);
    expect((await post({ session: "assistant", reason: "x" })).status).toBe(400);
    expect((await post({ session: "../x", reason: "x" })).status).toBe(400);
    expect((await post({ session: name, reason: " \x1b " })).status).toBe(400);
    expect((await post({ session: name, reason: "x".repeat(201) })).status).toBe(400);
    expect((await post({ session: `${tag}-nope`, reason: "x" })).status).toBe(404);
  });

  test("the session named assistant is marked as the assistant in the session list", async () => {
    made.push("assistant");
    Bun.spawnSync([zmxPath(), "attach", "assistant", "sh"], { env, cwd: tmp, stdin: "ignore", stdout: "ignore", stderr: "ignore" });
    await until(() => zmxNames().includes("assistant"), "a session named assistant");
    expect((await listed("assistant")).assistant).toBe(true);
    expect((await listed("assistant")).job).toBeUndefined();
    zmx("kill", "assistant", "--force");
    await until(() => !zmxNames().includes("assistant"), "the session named assistant to end");
  });

  test("blimpd send from the assistant makes the session a job, named by --job or the message's start; from another session it doesn't", async () => {
    const { name } = await fakeClaude("job2", "2b2b2b2b-2b2b-4b2b-8b2b-2b2b2b2b2b2b", []);
    expect(await cli(["send", name, "first", "--job", "say hi"], { ZMX_SESSION: "blimp-other" })).toMatchObject({ code: 0, out: `sent to ${name}`, err: "" });
    expect((await listed(name)).job).toBeUndefined();
    expect(await cli(["send", name, "hello", "there", "--job", "say hi"], { ZMX_SESSION: "assistant" })).toEqual({ code: 0, out: `sent to ${name}`, err: "" });
    expect((await listed(name)).job).toMatchObject({ reason: "say hi" });
    await until(() => zmx("history", name).stdout.toString().includes("hello there"), "the message in the session");
    expect(zmx("history", name).stdout.toString()).not.toContain("--job");
    expect(await cli(["send", name, "check", "the", "logs"], { ZMX_SESSION: "assistant" })).toMatchObject({ code: 0 });
    expect((await listed(name)).job).toMatchObject({ reason: "check the logs" });
  }, 20000);

  test("a job that starts waiting is told to the assistant within about 10 s, as a [blimp job update] line", async () => {
    // A stand-in assistant that echoes what's typed into it; blimpd keeps it, since one is already running.
    made.push("assistant");
    Bun.spawnSync([zmxPath(), "attach", "assistant", "sh", "-c", LOOP], { env, cwd: tmp, stdin: "ignore", stdout: "ignore", stderr: "ignore" });
    await until(() => zmxNames().includes("assistant"), "the stand-in assistant");
    let status = "";
    let viewer: Awaited<ReturnType<typeof socket>> | undefined;
    try {
      writeFileSync(join(tmp, "config.json"), JSON.stringify({ names: false, assistant: true }));
      viewer = await socket(`/sessions/assistant/attach?cols=250&rows=30`);
      const sid = "3c3c3c3c-3c3c-4c3c-8c3c-3c3c3c3c3c3c";
      const { name } = await fakeClaude("job3", sid, []);
      expect((await api("/assistant/jobs", { method: "POST", body: JSON.stringify({ session: name, reason: "fix the tests" }) })).status).toBe(204);
      await Bun.sleep(20); // the wait begins after the job was recorded
      mkdirSync(join(tmp, "status"), { recursive: true });
      status = join(tmp, "status", `${name}.json`);
      const prompt = promptFromHook({ hook_event_name: "PermissionRequest", tool_name: "Bash", tool_input: { command: "ls" }, cwd: tmp });
      writeFileSync(status, JSON.stringify({ state: "waiting", at: Date.now(), sessionId: sid, event: "PermissionRequest", prompt }));
      await until(() => viewer.text.includes(`[blimp job update] ${basename(tmp)} · fix the tests (${name}): needs you — Bash: `), "the job update in the assistant", 25000);
    } finally {
      viewer?.ws.close();
      if (status) rmSync(status, { force: true });
      writeFileSync(join(tmp, "config.json"), JSON.stringify({ names: false }));
      zmx("kill", "assistant", "--force");
      await until(() => !zmxNames().includes("assistant"), "the stand-in assistant to end");
    }
  }, 40000);
});

describe("starting sessions", () => {
  test("starts from a 120x36 PTY: the first viewer sees what the session printed before anyone attached", async () => {
    const dir = join(homeDir, tag);
    mkdirSync(dir);
    const r = await api("/sessions", { method: "POST", body: JSON.stringify({ dir, name: "start" }) });
    expect(r.status).toBe(201);
    const { name } = await r.json();
    made.push(name);
    expect(name).toBe(`${tag}-start`);
    // The client that created it is gone; the session isn't.
    await until(() => clients(name) === 0, "the creating zmx client to go");

    const s = await socket(`/sessions/${name}/attach?cols=100&rows=30`);
    await until(() => s.text.includes("fake-claude size=36 120"), "output printed before the first attach");
    type(s.ws, "ping\r");
    await until(() => /ping\r?\n[^]*ping/.test(s.text), "input echoed back by the session");
    s.ws.close();
  }, 15000);

  test("a first message goes to Claude as its prompt, cleaned, after --", async () => {
    const dir = join(homeDir, tag);
    mkdirSync(dir, { recursive: true });
    const post = (body: object) => api("/sessions", { method: "POST", body: JSON.stringify(body) });
    const r = await post({ dir, name: "first", prompt: "-fix\x1b the tests" });
    expect(r.status).toBe(201);
    const { name } = await r.json();
    made.push(name);
    const s = await socket(`/sessions/${name}/attach?cols=100&rows=30`);
    await until(() => flat(s.text).includes("-- -fix the tests]"), "the first message in Claude's arguments");
    s.ws.close();
    expect((await post({ dir, prompt: " \x1b " })).status).toBe(400);
    expect((await post({ dir, prompt: 5 })).status).toBe(400);
    expect((await post({ dir, shell: true, prompt: "hi" })).status).toBe(400);
  }, 15000);

  test("a model and an effort go to Claude Code before the -- and its first message; only for a new claude session", async () => {
    const dir = join(homeDir, tag);
    mkdirSync(dir, { recursive: true });
    const post = (body: object) => api("/sessions", { method: "POST", body: JSON.stringify(body) });
    // Every kind of character a model may have, reaching Claude as one argument.
    const r = await post({ dir, name: "model", prompt: "fix it", model: "claude-opus-5.5_x[1m]", effort: "high" });
    expect(r.status).toBe(201);
    const { name } = await r.json();
    made.push(name);
    const s = await socket(`/sessions/${name}/attach?cols=100&rows=30`);
    // Wrapped rows joined again: with the browser MCP's arguments the arguments line is longer than the terminal is wide.
    await until(() => s.text.replace(/\r\n/g, "").includes("--model claude-opus-5.5_x[1m] --effort high -- fix it]"), "the model and effort in Claude's arguments");
    s.ws.close();
    const refused = async (body: object) => {
      const r = await post({ dir, ...body });
      return [r.status, ((await r.json()) as any).error];
    };
    const badModel = [400, "model must be 1 to 60 letters, digits and . _ - [ ], not starting with -"];
    for (const model of ["claude opus", "x".repeat(61), "opus;", "", 5, "--dangerously-skip-permissions"]) expect(await refused({ model })).toEqual(badModel);
    // 60 characters is not too long: what's refused is the kind, and no session starts.
    expect(await refused({ kind: "shell", model: "m".repeat(60) })).toEqual([400, "only Claude Code, Antigravity or Codex takes a model"]);
    for (const effort of ["extreme", "HIGH", "", 3]) expect(await refused({ effort })).toEqual([400, "effort must be low, medium, high, xhigh or max"]);
    for (const kind of ["claude-glm", "shell"]) {
      expect(await refused({ kind, model: "opus" })).toEqual([400, "only Claude Code, Antigravity or Codex takes a model"]);
      expect(await refused({ kind, effort: "low" })).toEqual([400, "only Claude Code, Antigravity or Codex takes an effort"]);
    }
    expect(await refused({ shell: true, model: "opus" })).toEqual([400, "only Claude Code, Antigravity or Codex takes a model"]);
    const resume = "0123abcd-0123-0123-0123-0123456789ab";
    expect(await refused({ kind: "claude", resume, model: "opus" })).toEqual([400, "a resumed conversation keeps its model"]);
    expect(await refused({ kind: "claude", resume, effort: "max" })).toEqual([400, "a resumed conversation keeps its model"]);
  }, 15000);

  test("blimpd start starts a Claude session in a folder with its first message", async () => {
    const dir = join(homeDir, tag);
    mkdirSync(dir, { recursive: true });
    const r = await cli(["start", dir, "look", "--job", "the logs", "at", "the", "logs"], { ZMX_SESSION: "assistant" });
    expect(r.code).toBe(0);
    const name = r.out.match(/^started (\S+) in /)![1];
    made.push(name);
    expect(r.out).toBe(`started ${name} in ${dir}`);
    const s = await socket(`/sessions/${name}/attach?cols=100&rows=30`);
    await until(() => flat(s.text).includes("-- look at the logs]"), "the first message in Claude's arguments");
    s.ws.close();
    expect(((await (await api("/sessions")).json()) as any[]).find((x) => x.name === name).job).toMatchObject({ reason: "the logs" });
    const usage = "blimpd start: usage: blimpd start <folder> [--channel <id>] [--kind <k>] [--worker] [--worktree <name>] [--model <m>] [--effort <e>] <first message> [--job <reason>]";
    expect(await cli(["start", dir])).toMatchObject({ code: 1, err: usage });
    expect((await cli(["start", join(tmp, "elsewhere"), "hi"])).code).toBe(1);
  }, 15000);

  test("blimpd start reads --model and --effort only right after the folder, so the message can say them", async () => {
    const dir = join(homeDir, tag);
    mkdirSync(dir, { recursive: true });
    for (const [args, seen] of [
      [["--model", "opus", "--effort", "high", "hi", "there"], "--model opus --effort high -- hi there]"],
      [["--effort", "high", "--model", "opus", "hi", "there"], "--model opus --effort high -- hi there]"],
      // After the message's first word, --model is the message's: no model, nothing between the MCP config and the --.
      [["explain", "the", "--model", "flag"], "mcp.json -- explain the --model flag]"],
    ] as [string[], string][]) {
      const r = await cli(["start", dir, ...args]);
      expect(r.code).toBe(0);
      const name = r.out.match(/^started (\S+) in /)![1];
      made.push(name);
      const s = await socket(`/sessions/${name}/attach?cols=100&rows=30`);
      // Wrapped rows joined again: with the browser MCP's arguments the arguments line is longer than the terminal is wide.
      await until(() => s.text.replace(/\r\n/g, "").includes(seen), `${seen} in Claude's arguments`);
      s.ws.close();
    }
    // A missing value, a value that looks like a flag, or a flag twice is a usage error, and nothing starts.
    const usage = "blimpd start: usage: blimpd start <folder> [--channel <id>] [--kind <k>] [--worker] [--worktree <name>] [--model <m>] [--effort <e>] <first message> [--job <reason>]";
    const before = zmxNames().length;
    for (const args of [["--model", "--effort", "high", "hi"], ["--model"], ["--model", "opus", "--model", "haiku", "hi"], ["--model", "-x", "hi"]])
      expect(await cli(["start", dir, ...args])).toMatchObject({ code: 1, err: usage });
    expect(zmxNames().length).toBe(before);
    expect(await cli(["start", dir, "--effort", "extreme", "hi"])).toMatchObject({ code: 1, err: "blimpd start: effort must be low, medium, high, xhigh or max" });
  }, 20000);

  test("blimpd start reads --worker and --worktree there too, in any order, and sends them as worker and worktree", async () => {
    const repo = repoAt(join(homeDir, `${tag}-cli-repo`));
    const wt = join(homeDir, `${tag}-cli-wt`);
    git(repo, "worktree", "add", "-q", wt, "-b", "cli-feat");
    const profile = `--permission-mode auto --settings ${join(tmp, "worker-settings.json")}`;
    for (const [dir, args, seen] of [
      [repo, ["--worker", "--worktree", "w1", "build", "it"], `--worktree w1 ${profile} -- build it]`],
      [repo, ["--worktree", "w2", "--model", "opus", "--worker", "build", "it"], `--model opus --worktree w2 ${profile} -- build it]`],
      [wt, ["--worker", "build", "it"], `mcp.json ${profile} -- build it]`],
      [repo, ["--worktree", "w3", "look"], "mcp.json --worktree w3 -- look]"],
      // After the message's first word, they are the message's.
      [wt, ["explain", "--worker", "--worktree", "x"], "mcp.json -- explain --worker --worktree x]"],
    ] as [string, string[], string][]) {
      const r = await cli(["start", dir, ...args]);
      expect(r).toMatchObject({ code: 0 });
      const name = r.out.match(/^started (\S+) in /)![1];
      made.push(name);
      const s = await socket(`/sessions/${name}/attach?cols=100&rows=30`);
      // Wrapped rows joined again: with the browser MCP's arguments the arguments line is longer than the terminal is wide.
      await until(() => s.text.replace(/\r\n/g, "").includes(seen), `${seen} in Claude's arguments`);
      s.ws.close();
      expect(!!((await (await api("/sessions")).json()) as any[]).find((x) => x.name === name).worker).toBe(args[0] !== "explain" && args.includes("--worker"));
    }
    // A flag twice, --worktree without a name or with one that looks like a flag: a usage error, and nothing starts.
    const usage = "blimpd start: usage: blimpd start <folder> [--channel <id>] [--kind <k>] [--worker] [--worktree <name>] [--model <m>] [--effort <e>] <first message> [--job <reason>]";
    const before = zmxNames().length;
    for (const args of [["--worker", "--worker", "hi"], ["--worktree", "a", "--worktree", "b", "hi"], ["--worktree"], ["--worktree", "--worker", "hi"], ["--worker"]])
      expect(await cli(["start", repo, ...args])).toMatchObject({ code: 1, err: usage });
    expect(zmxNames().length).toBe(before);
    // blimpd's own refusals come back as they are.
    expect(await cli(["start", repo, "--worker", "hi"])).toMatchObject({ code: 1, err: "blimpd start: a worker needs its own worktree: give worktree, or start it in one" });
  }, 30000);

  // A repo with one commit.
  const git = (cwd: string, ...args: string[]) => {
    const r = Bun.spawnSync(["git", "-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", ...args], { cwd, stdout: "pipe", stderr: "pipe" });
    if (r.exitCode !== 0) throw new Error(r.stderr.toString());
  };
  const repoAt = (dir: string) => {
    mkdirSync(join(dir, "src"), { recursive: true });
    writeFileSync(join(dir, "src", "a"), "a");
    git(dir, "init", "-q", "-b", "main");
    git(dir, "add", ".");
    git(dir, "commit", "-q", "-m", "a");
    return dir;
  };

  test("a worktree and the worker profile go to Claude Code after the model and effort, before the --; a worker is remembered", async () => {
    const repo = repoAt(join(homeDir, `${tag}-repo`));
    const wt = join(homeDir, `${tag}-wt`);
    git(repo, "worktree", "add", "-q", wt, "-b", "feat");
    const profile = `--permission-mode auto --settings ${join(tmp, "worker-settings.json")}`;
    const settings = join(tmp, "worker-settings.json");
    writeFileSync(settings, '{"permissions":{"deny":[]}}'); // changed since blimpd started: a worker's start puts it back
    const started: Record<string, string> = {};
    for (const [as, body, seen] of [
      ["wt", { dir: repo, worktree: "t1" }, "--model opus --effort high --worktree t1 -- go]"],
      ["wk", { dir: wt, worker: true }, `--model opus --effort high ${profile} -- go]`],
      ["both", { dir: repo, worktree: "t2", worker: true }, `--model opus --effort high --worktree t2 ${profile} -- go]`],
    ] as [string, object, string][]) {
      const r = await api("/sessions", { method: "POST", body: JSON.stringify({ name: as, model: "opus", effort: "high", prompt: "go", ...body }) });
      expect(r.status).toBe(201);
      const { name } = await r.json();
      made.push(name);
      started[as] = name;
      const s = await socket(`/sessions/${name}/attach?cols=100&rows=30`);
      // Wrapped rows joined again: with the browser MCP's arguments the arguments line is longer than the terminal is wide.
      await until(() => s.text.replace(/\r\n/g, "").includes(seen), `${seen} in Claude's arguments`);
      s.ws.close();
    }
    const memo = JSON.parse(readFileSync(join(tmp, "workers.json"), "utf8"));
    expect(Object.keys(memo)).toEqual(expect.arrayContaining([started.both, started.wk]));
    expect(memo).not.toHaveProperty(started.wt);
    expect(memo[started.wk].at).toBeGreaterThan(Date.now() - 60_000);
    expect(statSync(settings).mode & 0o777).toBe(0o600);
    expect(JSON.parse(readFileSync(settings, "utf8")).permissions.deny).toContain("Bash(git push:*)");
    // Deleted: the next worker's start writes it again.
    rmSync(settings);
    const r = await api("/sessions", { method: "POST", body: JSON.stringify({ dir: wt, worker: true, prompt: "go" }) });
    expect(r.status).toBe(201);
    made.push(((await r.json()) as any).name);
    expect(JSON.parse(readFileSync(settings, "utf8")).permissions.deny).toContain("Bash(git push:*)");
  }, 20000);

  test("a worktree and a worker are refused when they can't work, and nothing starts", async () => {
    const repo = repoAt(join(homeDir, `${tag}-repo2`));
    const wt = join(homeDir, `${tag}-wt2`);
    git(repo, "worktree", "add", "-q", wt, "-b", "feat2");
    mkdirSync(join(repo, ".claude", "worktrees", "t9"), { recursive: true });
    const refused = async (body: object) => {
      const r = await api("/sessions", { method: "POST", body: JSON.stringify(body) });
      return [r.status, ((await r.json()) as any).error];
    };
    const before = zmxNames().length;
    const badName = [400, "worktree must be 1 to 50 letters, digits, _ and -, starting with a letter or digit"];
    // No dots: git refuses a..b, x.lock and a. as a branch.
    for (const worktree of ["-x", ".x", "a/b", "../x", "a b", "x".repeat(51), "", 5, "a..b", "x.lock", "a.", "a.b"]) expect(await refused({ dir: repo, worktree })).toEqual(badName);
    expect(await refused({ dir: wt, worker: "yes", prompt: "go" })).toEqual([400, "worker must be true or false"]);
    // 1. Claude Code only, and not on a resume.
    for (const kind of ["claude-glm", "codex", "shell"]) {
      expect(await refused({ dir: repo, kind, worktree: "t1" })).toEqual([400, "only Claude Code takes a worktree"]);
      expect(await refused({ dir: wt, kind, worker: true })).toEqual([400, "only Claude Code can be a worker"]);
    }
    expect(await refused({ dir: repo, shell: true, worktree: "t1" })).toEqual([400, "only Claude Code takes a worktree"]);
    const resume = "0123abcd-0123-0123-0123-0123456789ab";
    expect(await refused({ dir: repo, kind: "claude", resume, worktree: "t1" })).toEqual([400, "a resumed conversation can't move to a new worktree"]);
    expect(await refused({ dir: wt, kind: "claude", resume, worker: true })).toEqual([400, "a resumed conversation can't become a worker"]);
    // 2. A repo's top folder, not a folder in it, not a linked worktree, not a folder outside any repo.
    for (const dir of [join(repo, "src"), wt, join(homeDir, tag)]) {
      mkdirSync(dir, { recursive: true });
      expect(await refused({ dir, worktree: "t1" })).toEqual([400, `a worktree is made from a repo's top folder, and ${dir} isn't one`]);
    }
    // 3. Already there.
    expect(await refused({ dir: repo, worktree: "t9" })).toEqual([409, "a worktree named t9 is already there"]);
    // 4. A worker needs its brief.
    expect(await refused({ dir: wt, worker: true })).toEqual([400, "a worker needs a first message: its brief"]);
    // 5. And its own worktree.
    for (const dir of [repo, join(repo, "src")]) expect(await refused({ dir, worker: true, prompt: "go" })).toEqual([400, "a worker needs its own worktree: give worktree, or start it in one"]);
    expect(zmxNames().length).toBe(before);
  }, 20000);

  test("after a start with a worktree, blimpd waits for Claude to make it; a Claude that ended at once is a 409 saying why", async () => {
    const repo = repoAt(join(homeDir, `${tag}-repo4`));
    const post = async (worktree: string) => {
      const r = await api("/sessions", { method: "POST", body: JSON.stringify({ dir: repo, worktree, prompt: "go" }) });
      return [r.status, await r.json()];
    };
    const [status, body] = (await post("made")) as [number, any];
    made.push(body.name);
    expect(status).toBe(201);
    expect(existsSync(join(repo, ".claude", "worktrees", "made"))).toBe(true);
    const second = "If no session was ever opened in that folder, open one there and accept its trust question, then start again.";
    expect(await post("gone-1")).toEqual([409, { error: `Claude ended at once and made no worktree. ${second}` }]);
    expect(await post("refused-1")).toEqual([409, { error: `Error creating worktree: Workspace trust not yet accepted for ${repo} ${second}` }]);
  }, 20000);

  test("a viewer that attaches at once sees what the session printed, while `zmx list` asks all the time", async () => {
    // zmx counts a list asking at the same moment as a client, so blimpd once let its own client go before
    // it got there, and the first viewer got an empty screen (here, at the first start of each run).
    const lists = [1, 2, 3].map(() =>
      Bun.spawn(["sh", "-c", `while :; do "${zmxPath()}" list >/dev/null 2>&1; done`], { env, stdin: "ignore", stdout: "ignore", stderr: "ignore" }),
    );
    try {
      const dir = join(homeDir, tag);
      mkdirSync(dir, { recursive: true });
      for (let i = 0; i < 8; i++) {
        const r = await api("/sessions", { method: "POST", body: JSON.stringify({ dir, name: `busy${i}`, prompt: `go ${i}` }) });
        const { name } = await r.json();
        made.push(name);
        const s = await socket(`/sessions/${name}/attach?cols=100&rows=30`);
        await until(() => flat(s.text).includes(`-- go ${i}]`), `the first output of start ${i + 1}`);
        s.ws.close();
      }
    } finally {
      for (const l of lists) l.kill();
    }
  }, 60000);

  test("two starts at once get two sessions", async () => {
    const dir = join(homeDir, tag);
    const post = () => api("/sessions", { method: "POST", body: JSON.stringify({ dir, name: "twin" }) }).then((r) => r.json());
    const [a, b] = await Promise.all([post(), post()]);
    made.push(a.name, b.name);
    expect([a.name, b.name].sort()).toEqual([`${tag}-twin`, `${tag}-twin-2`]);
    expect(zmxNames()).toEqual(expect.arrayContaining([a.name, b.name]));
  }, 15000);

  test("shell: true starts the login shell without Claude, listed as kind shell", async () => {
    const dir = join(homeDir, tag);
    const r = await api("/sessions", { method: "POST", body: JSON.stringify({ dir, name: "sh", shell: true }) });
    expect(r.status).toBe(201);
    const { name } = await r.json();
    made.push(name);
    const s = await socket(`/sessions/${name}/attach?cols=100&rows=30`);
    // The fake shell got the login-shell arguments and no "-c exec claude".
    await until(() => s.text.includes("fake-shell size="), "the shell's first output");
    s.ws.close();
    const list = await (await api("/sessions")).json();
    expect(list.find((x: any) => x.name === name)?.kind).toBe("shell");
    const post = (body: object) => api("/sessions", { method: "POST", body: JSON.stringify(body) });
    expect((await post({ dir, shell: "yes" })).status).toBe(400);
    expect((await post({ dir, shell: true, resume: "0123abcd-0123-0123-0123-0123456789ab" })).status).toBe(400);
  }, 15000);

  test("DELETE /sessions/<name> ends the session; 404 for one that isn't there", async () => {
    const name = await shSession("doomed");
    const s = await socket(`/sessions/${name}/attach`);
    const r = await api(`/sessions/${name}`, { method: "DELETE" });
    expect(r.status).toBe(204);
    expect(zmxNames()).not.toContain(name);
    await until(() => s.closed?.code === 4000, "the attached client to see the session end");
    expect((await api(`/sessions/${name}`, { method: "DELETE" })).status).toBe(404);
    expect((await api(`/sessions/..%2F..`, { method: "DELETE" })).status).toBe(404);
    expect((await api(`/sessions/${name}`, { method: "DELETE" }, false)).status).toBe(401);
  }, 15000);
});

describe("handoff", () => {
  const claudeDir = join(tmp, "claude");
  // A stand-in Claude that, typed the handoff request, does what Claude would: writes the file, and the
  // request and a reply naming the file (relative to its folder) go in its transcript.
  const fakeWriter = join(tmp, "fake-handoff-claude");
  writeFileSync(
    fakeWriter,
    `#!/bin/sh
# $1: transcript, $2: folder
while IFS= read -r l; do case "$l" in *"Write a handoff so a fresh session"*)
  mkdir -p "$2/notes/today" && echo "# where it stands" > "$2/notes/today/HANDOFF-tests.md"
  t=$(date -u +%Y-%m-%dT%H:%M:%S.000Z)
  printf '{"type":"user","timestamp":"%s","message":{"role":"user","content":"Write a handoff so a fresh session can continue this work"}}\\n' "$t" >> "$1"
  printf '{"type":"assistant","timestamp":"%s","cwd":"%s","message":{"role":"assistant","content":[{"type":"text","text":"notes/today/HANDOFF-tests.md"}]}}\\n' "$t" "$2" >> "$1";;
esac; done
`,
  );
  chmodSync(fakeWriter, 0o755);

  async function fakeClaude(suffix: string, sessionId: string, dir: string) {
    const transcript = join(claudeDir, "projects", "p", `${sessionId}.jsonl`);
    mkdirSync(join(claudeDir, "sessions"), { recursive: true });
    mkdirSync(join(claudeDir, "projects", "p"), { recursive: true });
    writeFileSync(transcript, "");
    const name = await shSession(suffix, [fakeWriter, transcript, dir]);
    const pid = parseZmxList(zmx("list").stdout.toString()).find((s) => s.name === name)!.pid;
    writeFileSync(join(claudeDir, "sessions", `${pid}.json`), JSON.stringify({ sessionId, cwd: dir, status: "idle" }));
    return { name, transcript };
  }
  const handoff = (name: string) => api(`/sessions/${name}/handoff`, { method: "POST" });
  const listed = async (name: string) => ((await (await api("/sessions")).json()) as any[]).find((s) => s.name === name);

  test("POST /sessions/<name>/handoff: Claude writes the file, then a new session in the folder is told to read it, linked both ways", async () => {
    const dir = join(homeDir, `${tag}-ho`);
    mkdirSync(dir, { recursive: true });
    const { name } = await fakeClaude("ho1", "40404040-4040-4040-8040-404040404040", dir);
    const r = await handoff(name);
    expect([r.status, await r.json()]).toEqual([202, { state: "writing" }]);
    expect((await handoff(name)).status).toBe(409); // one at a time
    const started = await until(async () => (await listed(name))?.handoff?.state === "started" && (await listed(name)), "the new session to start", 15000);
    made.push(started.handoff.child);
    expect(started.handoff).toEqual({ state: "started", child: started.handoff.child, file: join(dir, "notes", "today", "HANDOFF-tests.md") });
    expect(started.handoff.child.startsWith(`${tag}-ho-`)).toBe(true);
    const child = await listed(started.handoff.child);
    expect([child.parent, child.kind, child.dir]).toEqual([name, "claude", dir]);
    const s = await socket(`/sessions/${started.handoff.child}/attach?cols=100&rows=30`);
    // Wrapped rows joined again: with the browser MCP's arguments (on a machine with Chrome, as CI), the
    // arguments line is longer than the terminal is wide (as for kinds, 217453f).
    await until(() => s.text.replace(/\r\n/g, "").includes("-- Read notes/today/HANDOFF-tests.md and do it]"), "the first message in Claude's arguments");
    s.ws.close();
    expect(statSync(join(tmp, "handoffs.json")).mode & 0o777).toBe(0o600);
  }, 30000);

  test("a session in its own worktree hands off to a new session in that worktree", async () => {
    const wt = join(tmp, ".claude", "worktrees", "ho-wt");
    mkdirSync(wt, { recursive: true });
    const { name } = await fakeClaude("ho5", "43434343-4343-4343-8343-434343434343", wt);
    expect([(await listed(name)).dir, (await listed(name)).cwd]).toEqual([realpathSync(tmp), wt]);
    expect((await handoff(name)).status).toBe(202);
    const started = await until(async () => (await listed(name))?.handoff?.state === "started" && (await listed(name)), "the new session to start", 15000);
    made.push(started.handoff.child);
    expect(started.handoff.file).toBe(join(wt, "notes", "today", "HANDOFF-tests.md"));
    expect((await listed(started.handoff.child)).dir).toBe(wt);
    const s = await socket(`/sessions/${started.handoff.child}/attach?cols=100&rows=30`);
    await until(() => s.text.replace(/\r\n/g, "").includes("-- Read notes/today/HANDOFF-tests.md and do it]"), "the first message, relative to the worktree");
    s.ws.close();
  }, 30000);

  test("refused while Claude asks something, for a session that isn't Claude, and for one that isn't there", async () => {
    const sid = "41414141-4141-4141-8141-414141414141";
    const { name } = await fakeClaude("ho2", sid, tmp);
    mkdirSync(join(tmp, "status"), { recursive: true });
    writeFileSync(join(tmp, "status", `${name}.json`), JSON.stringify({ state: "waiting", at: Date.now(), sessionId: sid, event: "PermissionRequest",
      prompt: { kind: "permission", tool: "Bash", summary: "Ran `ls`", options: ["Yes", "No"], keys: ["1", "\x1b"], answerable: true } }));
    const r = await handoff(name);
    expect([r.status, (await r.json()).error]).toEqual([409, "Claude is asking something. Answer it first."]);
    expect((await listed(name)).handoff).toBeUndefined();
    expect((await handoff(await shSession("ho3"))).status).toBe(400);
    expect((await handoff(`${tag}-nope`)).status).toBe(404);
  }, 15000);

  test("refused for a worker: its next session would start without the profile, in the repo's main folder", async () => {
    const { name } = await fakeClaude("ho4", "42424242-4242-4242-8242-424242424242", tmp);
    writeFileSync(join(tmp, "workers.json"), JSON.stringify({ [name]: { at: Date.now() } }));
    const r = await handoff(name);
    expect([r.status, (await r.json()).error]).toEqual([409, "A worker can't continue in a new session yet: start a new worker with what's left."]);
    expect((await listed(name)).worker).toBe(true);
    expect((await listed(name)).handoff).toBeUndefined();
  }, 15000);
});

describe("events", () => {
  test("sends the session list on connect, with state", async () => {
    const name = await shSession("c");
    const e = await socket("/events");
    const msg = await until(() => e.messages.find((m) => m.type === "sessions"), "sessions message");
    const s = msg.sessions.find((x: any) => x.name === name);
    expect(s).toMatchObject({ name, title: "(new session)", state: "unknown" });
    expect(msg.digests).toEqual({}); // names are off here

    // A hook file for it shows up within the 1 s check.
    mkdirSync(join(tmp, "status"), { recursive: true });
    writeFileSync(join(tmp, "status", `${name}.json`), JSON.stringify({ state: "waiting", at: Date.now() }));
    await until(
      () => e.messages.some((m) => m.type === "sessions" && m.sessions.some((x: any) => x.name === name && x.state === "waiting")),
      "waiting state",
      3000,
    );
    e.ws.close();
  });

  test("ports that programs in a session listen on: listed with the session, over /ports and the events socket", async () => {
    // A free port, then a web server on it inside a session (on IPv4), and one on IPv6 only.
    const free = () => {
      const s = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } });
      const p = s.port;
      s.stop(true);
      return p;
    };
    const [p4, p6] = [free(), free()];
    const serve = (host: string, port: number) => [
      "bun",
      "-e",
      `Bun.serve({ hostname: "${host}", port: ${port}, fetch: () => new Response("hi") }); setInterval(() => {}, 1e9)`,
    ];
    const v4 = await shSession("port4", serve("127.0.0.1", p4));
    const v6 = await shSession("port6", serve("::1", p6));
    const ports = await until(async () => {
      const list: any[] = await (await api("/ports")).json();
      return list.some((x) => x.port === p4) && list.some((x) => x.port === p6) && list;
    }, "the two ports", 10_000);
    expect(ports.find((x: any) => x.port === p4)).toMatchObject({ port: p4, host: "127.0.0.1", session: v4, command: "bun" });
    expect(ports.find((x: any) => x.port === p6)).toMatchObject({ port: p6, host: "::1", session: v6 });
    // Only this test's two sessions' ports, not blimpd's own socket. (Real sessions on this
    // machine may be serving something too, so only the test's are counted.)
    expect(ports.filter((x: any) => x.session.startsWith(tag)).map((x: any) => x.port).sort()).toEqual([p4, p6].sort());

    const e = await socket("/events");
    const msg = await until(() => e.messages.find((m) => m.type === "ports"), "ports message", 5000);
    expect(msg.ports.map((x: any) => x.port)).toContain(p4);
    zmx("kill", v4);
    await until(() => e.messages.some((m) => m.type === "ports" && !m.ports.some((x: any) => x.port === p4)), "port gone", 8000);
    e.ws.close();
  });

  test("watched folders and files report changes, debounced; paths outside home are ignored", async () => {
    const file = join(homeDir, "notes.md");
    writeFileSync(file, "one");
    const e = await socket("/events");
    e.ws.send(JSON.stringify({ type: "watch", paths: [homeDir, file, tmp] }));
    await Bun.sleep(100);
    writeFileSync(file, "two");
    writeFileSync(join(tmp, "outside.txt"), "x");
    const fs = await until(() => e.messages.find((m) => m.type === "fs"), "fs message");
    expect(fs.paths.sort()).toEqual([homeDir, file].sort());

    // A save by rename (what blimp and most editors do) keeps the file watched.
    e.messages.length = 0;
    expect((await api(`/fs/file?path=${encodeURIComponent(file)}`, { method: "PUT", body: "three" })).status).toBe(200);
    await until(() => e.messages.some((m) => m.type === "fs" && m.paths.includes(file)), "fs after rename save");
    await Bun.sleep(300);
    e.messages.length = 0;
    writeFileSync(file, "four");
    await until(() => e.messages.some((m) => m.type === "fs" && m.paths.includes(file)), "fs after a later write");
    expect(e.messages.flatMap((m) => m.paths ?? [])).not.toContain(tmp);
    e.ws.close();
  });
});

describe("server browser", () => {
  // Chrome is started by the first tab; without one on this server, opening a tab says how to get one.
  const chrome = findChrome();
  const site = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("<title>Served</title>hi", { headers: { "content-type": "text/html" } }) });
  afterAll(() => site.stop());
  // Two sleeping tabs, saved as blimpd saves them. blimpd runs in its own process, where the tests
  // can't put a tab to sleep, so they're in its tabs.json before it starts: describe bodies run as
  // the file loads, before beforeAll starts blimpd.
  const slept = `http://127.0.0.1:${site.port}/slept`;
  mkdirSync(join(tmp, "browser"), { recursive: true });
  writeFileSync(
    join(tmp, "browser", "tabs.json"),
    JSON.stringify([
      { folder: homeDir, url: slept, id: "slept-1", title: "Slept", asleep: true, madeAt: 1 },
      { folder: homeDir, url: `${slept}-2`, id: "slept-2", title: "Slept 2", asleep: true, madeAt: 2 },
    ]),
  );

  test("tabs: bad addresses and folders refused, an unknown tab is 404", async () => {
    const post = (body: object) => api("/browser/tabs", { method: "POST", body: JSON.stringify(body) });
    expect((await post({ dir: homeDir, url: "file:///etc/passwd" })).status).toBe(400);
    expect((await post({ dir: homeDir, url: "javascript:alert(1)" })).status).toBe(400);
    expect((await post({ url: "https://example.com/" })).status).toBe(400);
    expect((await post({ dir: "/etc", url: "https://example.com/" })).status).toBe(403);
    expect((await api("/browser/tabs/nope", { method: "DELETE" })).status).toBe(404);
    expect((await api("/browser/tabs", {}, false)).status).toBe(401);
    expect((await api("/browser/tabs/nope/wake", { method: "POST" })).status).toBe(404);
    expect((await api("/browser/tabs/slept-1/wake", { method: "POST" }, false)).status).toBe(401);
  });

  test("sleeping tabs: listed asleep over GET and the events socket, no view, closed by DELETE", async () => {
    const tabs = (await (await api("/browser/tabs")).json()) as any[];
    expect(tabs.find((t) => t.id === "slept-1")).toEqual({ id: "slept-1", folder: homeDir, url: slept, title: "Slept", asleep: true });
    const e = await socket("/events");
    await until(() => e.messages.some((m) => m.type === "browser" && m.tabs.some((t: any) => t.id === "slept-1" && t.asleep === true)), "the sleeping tab on the events socket");
    e.ws.close();
    expect((await api("/browser/tabs/slept-1/view")).status).toBe(404);
    expect((await api("/browser/tabs/slept-2", { method: "DELETE" })).status).toBe(204);
    expect(((await (await api("/browser/tabs")).json()) as any[]).some((t) => t.id === "slept-2")).toBe(false);
  });

  (chrome ? test : test.skip)("waking a sleeping tab: a new id in the old one's place", async () => {
    const r = await api("/browser/tabs/slept-1/wake", { method: "POST" });
    expect(r.status).toBe(200);
    const { id } = await r.json();
    expect(id).toBeString();
    expect(id).not.toBe("slept-1");
    const tabs = await until(async () => {
      const list = (await (await api("/browser/tabs")).json()) as any[];
      return list.some((t) => t.id === id) && list;
    }, "the woken tab");
    expect(tabs.find((t) => t.id === id)).toMatchObject({ folder: homeDir, url: slept });
    expect(tabs.find((t) => t.id === id).asleep).toBeUndefined();
    expect(tabs.some((t) => t.id === "slept-1")).toBe(false);
    expect((await api("/browser/tabs/slept-1/wake", { method: "POST" })).status).toBe(404);
    expect((await api(`/browser/tabs/${id}`, { method: "DELETE" })).status).toBe(204);
  }, 30_000);

  (chrome ? test : test.skip)("a tab opened for a folder: listed for it and not for others, over GET and the events socket, then closed", async () => {
    const e = await socket("/events");
    await until(() => e.messages.some((m) => m.type === "browser"), "the first browser message");
    const url = `http://127.0.0.1:${site.port}/a`;
    const r = await api("/browser/tabs", { method: "POST", body: JSON.stringify({ dir: homeDir, url }) });
    expect(r.status).toBe(201);
    const { id } = await r.json();
    const mine = await until(async () => ((await (await api(`/browser/tabs?dir=${encodeURIComponent(homeDir)}`)).json()) as any[]).find((t) => t.id === id), "the tab");
    expect(mine).toMatchObject({ folder: homeDir, url });
    expect(await (await api(`/browser/tabs?dir=${encodeURIComponent(homedir())}`)).json()).toEqual([]);
    await until(() => e.messages.some((m) => m.type === "browser" && m.tabs.some((t: any) => t.id === id && t.title === "Served")), "the tab with its title on the events socket", 8000);
    // A live view: frames (JPEG) once it has a size; a click goes to the page.
    expect((await api(`/browser/tabs/nope/view`)).status).toBe(404);
    const v = await socket(`/browser/tabs/${id}/view`);
    const frames: ArrayBuffer[] = [];
    v.ws.onmessage = (ev) => (typeof ev.data === "string" ? v.messages.push(JSON.parse(ev.data)) : frames.push(ev.data as ArrayBuffer));
    v.ws.send(JSON.stringify({ type: "size", width: 320, height: 200, scale: 1 }));
    await until(() => frames.length > 0, "a frame");
    expect(new Uint8Array(frames[0])[0]).toBe(0xff);
    await until(() => v.messages.some((m) => m.type === "info" && m.url === url), "the view's info");
    v.ws.close();
    expect((await api(`/browser/tabs/${id}`, { method: "DELETE" })).status).toBe(204);
    await until(async () => !((await (await api("/browser/tabs")).json()) as any[]).some((t) => t.id === id), "the tab to close");
    e.ws.close();
  }, 30_000);
});

describe("files over HTTP", () => {
  test("read, conflict, overwrite, list, 403 outside home", async () => {
    const file = join(homeDir, "a.txt");
    writeFileSync(file, "hello");
    const q = (p: string) => encodeURIComponent(p);

    const r = await api(`/fs/file?path=${q(file)}`);
    expect(await r.text()).toBe("hello");
    expect(r.headers.get("access-control-expose-headers")).toBe("X-Blimp-Mtime");
    const mtime = Number(r.headers.get("x-blimp-mtime"));

    const put = await api(`/fs/file?path=${q(file)}&baseMtime=${mtime}`, { method: "PUT", body: "edited" });
    expect(put.status).toBe(200);
    const { mtime: m2 } = await put.json();
    const stale = await api(`/fs/file?path=${q(file)}&baseMtime=${mtime - 1000}`, { method: "PUT", body: "mine" });
    expect(stale.status).toBe(409);
    expect(await stale.json()).toEqual({ error: "changed on the server", mtime: m2 });
    expect(readFileSync(file, "utf8")).toBe("edited");

    const list = await (await api(`/fs/list?path=${q(homeDir)}`)).json();
    expect(list.path).toBe(homeDir);
    expect(list.real).toBe(homeDir);
    expect(list.entries.map((e: any) => e.name)).toContain("a.txt");

    const realDir = join(homeDir, "real-folder");
    const symDir = join(homeDir, "sym-folder");
    mkdirSync(realDir);
    symlinkSync(realDir, symDir);
    const symList = await (await api(`/fs/list?path=${q(symDir)}`)).json();
    expect(symList.path).toBe(symDir);
    expect(symList.real).toBe(realpathSync(realDir));

    expect((await api(`/fs/list?path=${q(tmp)}`)).status).toBe(403);
    expect((await api(`/fs/file?path=${q("/etc/passwd")}`)).status).toBe(403);
    expect((await api(`/fs/list?path=${q(join(homeDir, "missing"))}`)).status).toBe(404);
    expect((await api(`/fs/files?root=${q(homeDir)}`)).status).toBe(200);
  });

  test("mkdir and create: new names only, inside home, parent must exist", async () => {
    const post = (route: string, path: string) => api(route, { method: "POST", body: JSON.stringify({ path }) });
    const dir = join(homeDir, "made");
    expect((await post("/fs/mkdir", dir)).status).toBe(201);
    expect(statSync(dir).isDirectory()).toBe(true);
    expect((await post("/fs/mkdir", dir)).status).toBe(409);
    const file = join(dir, "new.txt");
    const r = await post("/fs/create", file);
    expect(r.status).toBe(201);
    expect((await r.json()).mtime).toBeGreaterThan(0);
    expect(readFileSync(file, "utf8")).toBe("");
    writeFileSync(file, "keep me");
    expect((await post("/fs/create", file)).status).toBe(409);
    expect(readFileSync(file, "utf8")).toBe("keep me");
    expect((await post("/fs/mkdir", join(homeDir, "no/such/parent"))).status).toBe(403);
    expect((await post("/fs/mkdir", join(tmp, "outside"))).status).toBe(403);
    expect((await post("/fs/create", "relative.txt")).status).toBe(400);
    expect((await api("/fs/mkdir", { method: "POST", body: "{}" })).status).toBe(400);
  });

  test("rename and move: never over a name that's there, never a folder into itself; delete: files and folders", async () => {
    const q = (p: string) => encodeURIComponent(p);
    const mv = (from: unknown, to: unknown) => api("/fs/rename", { method: "POST", body: JSON.stringify({ from, to }) });
    const del = (p: string) => api(`/fs/file?path=${q(p)}`, { method: "DELETE" });
    const dir = join(homeDir, "mv");
    mkdirSync(join(dir, "docs"), { recursive: true });
    writeFileSync(join(dir, "a.txt"), "a");
    writeFileSync(join(dir, "docs", "b.txt"), "b");

    const r = await mv(join(dir, "a.txt"), join(dir, "c.txt"));
    expect(r.status).toBe(200);
    expect(await r.json()).toEqual({ path: join(dir, "c.txt") });
    expect(readFileSync(join(dir, "c.txt"), "utf8")).toBe("a");
    expect((await mv(join(dir, "c.txt"), join(dir, "docs", "c.txt"))).status).toBe(200);
    expect(readFileSync(join(dir, "docs", "c.txt"), "utf8")).toBe("a");

    writeFileSync(join(dir, "b.txt"), "other b");
    expect((await mv(join(dir, "b.txt"), join(dir, "docs", "b.txt"))).status).toBe(409);
    expect(readFileSync(join(dir, "docs", "b.txt"), "utf8")).toBe("b");
    expect((await mv(join(dir, "docs"), join(dir, "docs", "docs"))).status).toBe(400);
    expect((await mv(join(dir, "missing"), join(dir, "x"))).status).toBe(404);
    expect((await mv(join(dir, "b.txt"), join(dir, "no", "b.txt"))).status).toBe(404);
    expect(existsSync(join(dir, "no"))).toBe(false);
    expect((await mv(join(dir, "b.txt"), join(tmp, "b.txt"))).status).toBe(403);
    expect((await mv(join(dir, "b.txt"), "b2.txt")).status).toBe(400);
    expect((await mv(join(dir, "b.txt"), undefined)).status).toBe(400);

    expect((await del(join(dir, "b.txt"))).status).toBe(204);
    expect(existsSync(join(dir, "b.txt"))).toBe(false);
    expect((await del(join(dir, "docs"))).status).toBe(204);
    expect(existsSync(join(dir, "docs"))).toBe(false);
    expect((await del(join(dir, "docs"))).status).toBe(404);
    // Home itself and blimp's own files: the secrets tests below, on a blimpd with a home of its own.
    expect((await del("/etc/passwd")).status).toBe(403);
    expect((await api(`/fs/file?path=relative`, { method: "DELETE" })).status).toBe(400);
  });

  test("download: a file as it is, a folder as .tar.gz; inside home only", async () => {
    const q = (p: string) => encodeURIComponent(p);
    const dir = join(homeDir, "dl");
    mkdirSync(join(dir, "sub"), { recursive: true });
    writeFileSync(join(dir, "a.bin"), new Uint8Array([0, 1, 2, 255]));
    writeFileSync(join(dir, "sub", "b.txt"), "bee");
    symlinkSync("/etc/passwd", join(dir, "sub", "out"));

    const f = await api(`/fs/download?path=${q(join(dir, "a.bin"))}`);
    expect(f.status).toBe(200);
    expect([...new Uint8Array(await f.arrayBuffer())]).toEqual([0, 1, 2, 255]);
    expect(f.headers.get("content-disposition")).toBe(`attachment; filename*=UTF-8''a.bin`);

    const t = await api(`/fs/download?path=${q(dir)}`);
    expect(t.status).toBe(200);
    expect(t.headers.get("content-disposition")).toBe(`attachment; filename*=UTF-8''dl.tar.gz`);
    const tgz = join(tmp, "dl.tar.gz");
    writeFileSync(tgz, new Uint8Array(await t.arrayBuffer()));
    const listing = Bun.spawnSync(["tar", "-tvzf", tgz]).stdout.toString();
    expect(listing).toContain("dl/a.bin");
    expect(listing).toContain("dl/sub/b.txt");
    // A symlink goes in as a link; what it points at outside home is never read.
    expect(listing).toMatch(/dl\/sub\/out -> \/etc\/passwd/);
    expect(listing).not.toContain("root:");

    // tar failing part way (an unreadable file) fails the download instead of ending it short.
    writeFileSync(join(dir, "sub", "locked"), "x");
    chmodSync(join(dir, "sub", "locked"), 0);
    const bad = await api(`/fs/download?path=${q(dir)}`);
    expect(bad.status).toBe(200);
    expect(await bad.arrayBuffer().then(() => "complete", () => "failed")).toBe("failed");
    chmodSync(join(dir, "sub", "locked"), 0o600);

    expect((await api(`/fs/download?path=${q("/etc/passwd")}`)).status).toBe(403);
    expect((await api(`/fs/download?path=${q(join(dir, "missing"))}`)).status).toBe(404);
  });

  test("upload: new names only unless replace, never into a folder's name, streamed into place", async () => {
    const q = (p: string) => encodeURIComponent(p);
    const dir = join(homeDir, "ul");
    mkdirSync(join(dir, "taken-dir"), { recursive: true });
    const put = (path: string, body: BodyInit, mode = "new") => api(`/fs/upload?path=${q(path)}&mode=${mode}`, { method: "PUT", body });

    const big = new Uint8Array(3 * 1024 * 1024).map((_, i) => i % 251);
    const r = await put(join(dir, "big.bin"), big);
    expect(r.status).toBe(201);
    expect((await r.json()).size).toBe(big.length);
    expect(readFileSync(join(dir, "big.bin")).equals(Buffer.from(big))).toBe(true);

    expect((await put(join(dir, "big.bin"), "other")).status).toBe(409);
    expect(readFileSync(join(dir, "big.bin")).length).toBe(big.length);
    expect((await put(join(dir, "big.bin"), "other", "replace")).status).toBe(201);
    expect(readFileSync(join(dir, "big.bin"), "utf8")).toBe("other");

    // Replace keeps the file's permissions (a 600 key stays 600, a script stays runnable).
    writeFileSync(join(dir, "key"), "old");
    chmodSync(join(dir, "key"), 0o600);
    expect((await put(join(dir, "key"), "new", "replace")).status).toBe(201);
    expect(statSync(join(dir, "key")).mode & 0o777).toBe(0o600);
    rmSync(join(dir, "key"));

    expect((await put(join(dir, "taken-dir"), "x", "replace")).status).toBe(409);
    expect((await put(join(dir, "f.txt"), "x", "sideways")).status).toBe(400);
    expect((await put(join(tmp, "outside.txt"), "x")).status).toBe(403);
    expect((await put(join(dir, "no/such/f.txt"), "x")).status).toBe(403);
    // No temp files left behind.
    expect(readdirSync(dir).sort()).toEqual(["big.bin", "taken-dir"]);
  });

  test("POST /sessions checks resume ids and the home folder", async () => {
    const post = (body: object) => api("/sessions", { method: "POST", body: JSON.stringify(body) });
    expect((await post({ dir: homeDir, resume: "$(touch /tmp/x)" })).status).toBe(400);
    expect((await post({ dir: tmp })).status).toBe(403);
    expect((await post({})).status).toBe(400);
  });
});

function pathWithout(pathEnv: string | undefined, binDir: string, exclude: string): string {
  return (pathEnv ?? "")
    .split(":")
    .filter(Boolean)
    .map((d, i) => {
      if (!existsSync(join(d, exclude))) return d;
      const shadow = join(binDir, `shadow-${i}`);
      if (!existsSync(shadow)) {
        mkdirSync(shadow, { recursive: true });
        for (const entry of readdirSync(d)) {
          if (entry !== exclude) symlinkSync(join(d, entry), join(shadow, entry));
        }
      }
      return shadow;
    })
    .join(":");
}

// A second blimpd, with a temp home: the Z.ai key, ~/.codex and kinds.json it reads and writes
// are all in there, never in the real home. The fake launchers are first on its PATH, and host `agy` is excluded.
describe("kinds and keys", () => {
  const kTmp = mkdtempSync(join(tmpdir(), "blimp-kinds-"));
  const kHome = realpathSync(mkdtempSync(join(tmpdir(), "blimp-kinds-home-")));
  const kSock = join(kTmp, "blimpd.sock");
  const keyFile = join(kHome, ".config", "zai", "key");
  const KEY = "zai-test-key.0123456789abcdef";
  let kServer: ReturnType<typeof Bun.spawn>;
  let kToken = "";
  const kApi = (path: string, init: RequestInit = {}) =>
    fetch(`http://blimpd${path}`, { ...init, unix: kSock, headers: { Authorization: `Bearer ${kToken}`, ...(init.headers as any) } } as any);
  const post = (body: object) => kApi("/sessions", { method: "POST", body: JSON.stringify(body) });
  const kinds = async () => (await (await kApi("/kinds")).json()) as { id: string; label: string; available: boolean; harness?: string; note?: string }[];
  const dir = join(kHome, tag);
  const blimpdLog = join(kTmp, "blimpd.log");
  const kPath = `${fakeBin}:${pathWithout(env.PATH, kTmp, "agy")}`;
  const browserOn = !!findChrome(kHome, (n) => Bun.which(n, { PATH: kPath })) && !!Bun.which("npx", { PATH: kPath });
  // Claude and Codex always get blimp's MCP (the show tool), and the browser's too when this blimpd finds a Chrome
  // (in kHome or on PATH) and npx (browser/mcp.ts): what's added to their arguments (Claude: the file with both then).
  const claudeMcp = `--mcp-config ${browserOn ? join(kTmp, "browser", "mcp.json") : join(kTmp, "mcp.json")}`;
  // env_vars: the two variables Codex passes on to each server (kinds.ts).
  const codexEnv = (name: string) => String.raw` -c mcp_servers\.${name}\.env_vars=\["ZMX_SESSION","BLIMPD_SOCKET"\]`;
  const blimpCodex = String.raw`-c mcp_servers\.blimp\.command="[^"]+" -c mcp_servers\.blimp\.args=\[[^\]]*"visuals-mcp"\]` + codexEnv("blimp");
  const browserCodex = String.raw` -c mcp_servers\.blimp-browser\.command="[^"]+" -c mcp_servers\.blimp-browser\.args=\[[^\]]*"browser-mcp"\]` + codexEnv("blimp-browser");
  const codexMcp = new RegExp(`^${blimpCodex}${browserOn ? browserCodex : ""}$`);
  const withMcp = (rest: string) => [claudeMcp, rest].filter(Boolean).join(" ");

  // Starts a session of this kind and returns its name and what it printed first.
  async function startKind(kind: string, name: string, waitFor: string, extra = {}) {
    const r = await post({ dir, name, kind, ...extra });
    expect(r.status).toBe(201);
    const { name: made_ } = await r.json();
    made.push(made_);
    const s = await new Promise<Awaited<ReturnType<typeof socket>>>((res, rej) => {
      const ws = new WebSocket(`ws+unix://${kSock}:/sessions/${made_}/attach?token=${kToken}`);
      ws.binaryType = "arraybuffer";
      const x = { ws, text: "", messages: [] as any[], closed: undefined as any };
      ws.onmessage = (e) => (x.text += typeof e.data === "string" ? "" : new TextDecoder().decode(e.data));
      ws.onopen = () => res(x);
      ws.onerror = () => rej(new Error("attach failed"));
    });
    await until(() => s.text.includes(waitFor), `${kind} output`);
    s.ws.close();
    // Lines the terminal wrapped at 120 columns joined again: with the browser MCP's arguments
    // (on a machine with Chrome), the arguments line is longer than that.
    return { name: made_, text: s.text.replace(/\r\n/g, "") };
  }

  beforeAll(async () => {
    mkdirSync(dir);
    const out = Bun.file(blimpdLog);
    const kEnv: Record<string, string | undefined> = {
      ...env,
      HOME: kHome,
      BLIMPD_SOCKET: kSock,
      SHELL: fakeShell,
      PATH: kPath,
      BLIMP_TEST_PROFILE: join(kHome, "profile"),
    };
    delete kEnv.CODEX_HOME;
    writeFileSync(join(kTmp, "config.json"), JSON.stringify({ names: false }));
    kServer = Bun.spawn([process.execPath, join(import.meta.dir, "..", "src", "main.ts"), "serve"], { env: kEnv, stdout: out, stderr: out });
    await until(() => {
      try {
        return statSync(kSock).isSocket() && (kToken = readFileSync(join(kTmp, "token"), "utf8").trim());
      } catch {
        return false;
      }
    }, "the second blimpd to start");
  });

  afterAll(() => {
    kServer?.kill();
    rmSync(kTmp, { recursive: true, force: true });
    rmSync(kHome, { recursive: true, force: true });
  });

  test("GET /kinds: in order, with why one isn't available, and Codex's sign-in", async () => {
    expect(await kinds()).toEqual([
      { id: "claude", label: "Claude Code", available: true },
      { id: "claude-glm", label: "Claude Code on GLM", available: false, note: "Add a Z.ai key in Settings" },
      { id: "codex", label: "Codex", available: true, note: "not signed in" },
      { id: "shell", label: "Shell", available: true },
    ]);
    mkdirSync(join(kHome, ".codex"));
    writeFileSync(join(kHome, ".codex", "auth.json"), "{}");
    expect((await kinds()).find((k) => k.id === "codex")?.note).toBe("signed in");
    expect((await post({ dir, kind: "claude-glm" })).status).toBe(400);
    expect((await post({ dir, kind: "nope" })).status).toBe(400);
    expect((await post({ dir, kind: 3 })).status).toBe(400);
    expect((await post({ dir, kind: "codex", shell: true })).status).toBe(400);
    expect((await post({ dir, kind: "codex-login", resume: "0123abcd-0123-0123-0123-0123456789ab" })).status).toBe(400);
    expect((await post({ dir, kind: "shell", resume: "0123abcd-0123-0123-0123-0123456789ab" })).status).toBe(400);
  });

  test("PUT /keys/zai: 600 in a 700 folder, 400 for a bad key, never returned; DELETE takes it out", async () => {
    const put = (body: unknown) => kApi("/keys/zai", { method: "PUT", body: JSON.stringify(body) });
    for (const bad of ["short", "has a space in it", "x".repeat(501), "tab\there-and-more", 42, undefined])
      expect((await put({ key: bad })).status).toBe(400);
    expect((await kApi("/keys/zai", { method: "PUT", body: "not json" })).status).toBe(400);
    expect(existsSync(keyFile)).toBe(false);

    expect((await put({ key: KEY })).status).toBe(204);
    expect(readFileSync(keyFile, "utf8")).toBe(KEY);
    expect(statSync(keyFile).mode & 0o777).toBe(0o600);
    expect(statSync(join(kHome, ".config", "zai")).mode & 0o777).toBe(0o700);
    expect(readdirSync(join(kHome, ".config", "zai"))).toEqual(["key"]); // no temp file left
    const keys = await kApi("/keys");
    expect(await keys.text()).toBe('{"zai":true}');
    expect((await kinds()).find((k) => k.id === "claude-glm")).toEqual({ id: "claude-glm", label: "Claude Code on GLM", available: true });

    expect((await kApi("/keys/zai", { method: "DELETE" })).status).toBe(204);
    expect(existsSync(keyFile)).toBe(false);
    expect(await (await kApi("/keys")).json()).toEqual({ zai: false });
    expect((await kinds()).find((k) => k.id === "claude-glm")?.available).toBe(false);
  });

  test("the fs api never serves blimp's own key files, nor a folder that holds one", async () => {
    expect((await kApi("/keys/zai", { method: "PUT", body: JSON.stringify({ key: KEY }) })).status).toBe(204);
    const q = (p: string) => encodeURIComponent(p);
    const r = await kApi(`/fs/file?path=${q(keyFile)}`);
    expect(r.status).toBe(403); // plain home containment would have served the key here
    expect(await r.text()).not.toContain(KEY);
    expect((await kApi(`/fs/download?path=${q(join(kHome, ".config"))}`)).status).toBe(403);
    expect((await kApi(`/fs/download?path=${q(kHome)}`)).status).toBe(403); // its tar would archive the key
  });

  test("POST /sessions starts each kind's command; the GLM key goes in the environment only", async () => {
    expect((await kApi("/keys/zai", { method: "PUT", body: JSON.stringify({ key: KEY }) })).status).toBe(204);
    // A login profile with its own Anthropic settings: they must not win over GLM's.
    writeFileSync(
      join(kHome, "profile"),
      "export ANTHROPIC_BASE_URL=https://elsewhere.example ANTHROPIC_AUTH_TOKEN=theirs ANTHROPIC_MODEL=their-model ANTHROPIC_API_KEY=theirs\n",
    );
    const claude = await startKind("claude", "k-claude", "custom=");
    expect(claude.text).toContain("fake-claude size=36 120");
    expect(claude.text).toContain(`args:[${claudeMcp}]`);
    expect(claude.text).not.toContain("token=from-key-file");
    const conv = "0123abcd-0123-0123-0123-0123456789ab";
    const glm = await startKind("claude-glm", "k-glm", "token=from-key-file", { resume: conv });
    expect(glm.text).toContain("fake-claude size=36 120");
    expect(glm.text).toContain(`args:[${withMcp(`--resume ${conv}`)}]`);
    // Claude Code's own key is unset, as claude-glm does, so the Z.ai one is used, at Z.ai.
    expect(glm.text).toContain("model=GLM-5.3 fast=GLM-5.3-Flash apikey=unset");
    // GLM-5.3's real window, so Claude Code doesn't compact at the 200k it assumes for a model it doesn't know.
    expect(glm.text).toContain("url=https://api.z.ai/api/anthropic zaitoken=unset window=1048576");
    // Resume with no kind (the apps' Earlier lists): a conversation that ran on GLM goes on on GLM.
    const glmConv = "0123abcd-0123-0123-0123-0123456789ac";
    const convDir = join(tmp, "claude", "projects", dir.replace(/[^A-Za-z0-9]/g, "-"));
    mkdirSync(convDir, { recursive: true });
    writeFileSync(join(convDir, `${glmConv}.jsonl`), JSON.stringify({ type: "assistant", message: { role: "assistant", model: "GLM-5.3", content: [] } }) + "\n");
    const again = await startKind(undefined as any, "k-glm-again", "token=from-key-file", { resume: glmConv });
    expect(again.text).toContain(`args:[${withMcp(`--resume ${glmConv}`)}]`);
    expect(again.text).toContain("model=GLM-5.3 fast=GLM-5.3-Flash apikey=unset");
    const codex = await startKind("codex", "k-codex", "custom=");
    expect(codex.text).toContain("fake-codex size=36 120");
    expect(codex.text.match(/args:\[(.*)\]/)?.[1]).toMatch(codexMcp);
    expect(codex.text).not.toContain("token=from-key-file");
    const login = await startKind("codex-login", "k-login", "custom=");
    expect(login.text).toContain("args:[login --device-auth]");
    const sh = await startKind("shell", "k-sh", "fake-shell size=");
    expect(sh.text).not.toContain("fake-claude");

    // The key is in no command line, no zmx list, no API answer and no log.
    const ps = Bun.spawnSync(["ps", "-eo", "args"]).stdout.toString();
    expect(ps).not.toContain(KEY);
    const zmxList = zmx("list").stdout.toString();
    expect(zmxList).toContain(glm.name);
    expect(zmxList).not.toContain(KEY);
    for (const path of ["/sessions", "/kinds", "/keys"]) expect(await (await kApi(path)).text()).not.toContain(KEY);
    expect(readFileSync(blimpdLog, "utf8")).not.toContain(KEY);
    expect(readFileSync(join(kTmp, "session-kinds.json"), "utf8")).not.toContain(KEY);

    // Each session reports the kind it was started with; one made outside blimp is still a shell.
    const outside = await shSession("k-outside");
    const list: any[] = await (await kApi("/sessions")).json();
    const of = (n: string) => list.find((x) => x.name === n);
    expect(of(claude.name)).toMatchObject({ kind: "claude" });
    expect(of(claude.name).label).toBeUndefined();
    expect(of(glm.name)).toMatchObject({ kind: "claude-glm", label: "GLM" });
    expect(of(codex.name)).toMatchObject({ kind: "codex", label: "Codex" });
    expect(of(login.name)).toMatchObject({ kind: "codex-login", label: "Codex sign-in" });
    expect(of(sh.name)).toMatchObject({ kind: "shell" });
    expect(of(outside)).toMatchObject({ kind: "shell" });

    // Ended sessions leave the remembered kinds at the next start.
    zmx("kill", codex.name);
    await until(() => !zmxNames().includes(codex.name), "codex session to end");
    await startKind("shell", "k-sh2", "fake-shell size=");
    expect(Object.keys(JSON.parse(readFileSync(join(kTmp, "session-kinds.json"), "utf8")))).not.toContain(codex.name);
  }, 30000);

  test("custom kinds from kinds.json: listed before Shell and started; a bad file is ignored with a note", async () => {
    const file = join(kTmp, "kinds.json");
    writeFileSync(
      file,
      JSON.stringify({ kinds: [{ id: "review", label: "Codex review", command: ["codex", "--profile", "x y"], env: { CUSTOM_VAR: "hi" } }], glm: { model: "GLM-9", fast: "GLM-9-Air" } }),
    );
    const list = await kinds();
    expect(list.map((k) => k.id)).toEqual(["claude", "claude-glm", "codex", "review", "shell"]);
    expect(list.find((k) => k.id === "review")).toEqual({ id: "review", label: "Codex review", available: true, harness: "custom" });
    writeFileSync(
      file,
      JSON.stringify({ kinds: [...JSON.parse(readFileSync(file, "utf8")).kinds, { id: "gone", label: "Gone", command: ["not-installed-anywhere"] }], glm: { model: "GLM-9", fast: "GLM-9-Air" } }),
    );
    expect((await kinds()).find((k) => k.id === "gone")).toEqual({ id: "gone", label: "Gone", available: false, harness: "custom", note: "not-installed-anywhere isn't installed" });
    expect((await post({ dir, kind: "gone" })).status).toBe(400);
    const r = await startKind("review", "k-review", "custom=hi");
    expect(r.text).toContain("fake-codex size=");
    expect(r.text).toContain("args:[--profile x y]");
    const glm = await startKind("claude-glm", "k-glm9", "token=from-key-file");
    expect(glm.text).toContain("model=GLM-9 fast=GLM-9-Air");
    const sessions: any[] = await (await kApi("/sessions")).json();
    expect(sessions.find((x) => x.name === r.name)).toMatchObject({ kind: "review", label: "Codex review" });

    for (const [bad, why] of [
      ["{ not json", "is ignored"],
      [JSON.stringify({ kinds: [{ id: "codex", label: "Mine", command: ["x"] }] }), "built-in"],
      [JSON.stringify({ kinds: [{ id: "a b", label: "Mine", command: ["x"] }] }), "plain id"],
      [JSON.stringify({ kinds: [{ id: "mine", label: "Mine", command: "x --y" }] }), "list of words"],
      [JSON.stringify({ kinds: [{ id: "mine", label: "Mine", command: ["x"], env: { A: 1 } }] }), "env"],
    ]) {
      writeFileSync(file, bad);
      const list = await kinds();
      expect(list.map((k) => k.id)).toEqual(["claude", "claude-glm", "codex", "kinds.json", "shell"]);
      const note = list.find((k) => k.id === "kinds.json")!;
      expect(note.available).toBe(false);
      expect(note.note).toContain(why);
    }
    expect((await post({ dir, kind: "review" })).status).toBe(400);
    expect((await post({ dir, kind: "kinds.json" })).status).toBe(400);
    rmSync(file);
  }, 30000);

  test("custom Claude kind (claude-glm-morph) keeps its kind id and supports --resume", async () => {
    const morphCmd = join(kTmp, "claude-glm-morph");
    writeFileSync(morphCmd, "#!/bin/sh\necho \"fake-morph args:[$*]\"\nexec cat\n");
    chmodSync(morphCmd, 0o755);
    const file = join(kTmp, "kinds.json");
    writeFileSync(
      file,
      JSON.stringify({
        kinds: [{ id: "claude-glm-morph", label: "GLM + Morph", command: [morphCmd], kind: "claude-glm" }],
      }),
    );
    const conv = "0123abcd-0123-0123-0123-0123456789ad";
    const res = await startKind("claude-glm-morph", "k-gmorph", "fake-morph args:", { resume: conv });
    expect(res.text).toContain(`fake-morph args:[--resume ${conv}]`);
    const sessions: any[] = await (await kApi("/sessions")).json();
    expect(sessions.find((x) => x.name === res.name)).toMatchObject({
      kind: "claude-glm-morph",
      label: "GLM + Morph",
      harness: "glm",
      pill: { harness: "glm", text: "GLM + Morph" },
    });
    rmSync(file);
  }, 15000);

  test("a custom kind can say it runs Claude Code as a built-in kind: it starts by its own command and is gated and shown as that kind", async () => {
    const file = join(kTmp, "kinds.json");
    const mine = { id: "my-glm", label: "My GLM", command: [join(fakeBin, "claude"), "--flag"] };
    const conv = "0123abcd-0123-0123-0123-0123456789ad";
    const refused = async (body: object) => {
      const r = await post({ dir, ...body });
      return [r.status, ((await r.json()) as any).error];
    };
    // A plain custom kind isn't an agent harness to blimpd: no first message and no resume.
    writeFileSync(file, JSON.stringify({ kinds: [mine] }));
    expect(await refused({ kind: "my-glm", prompt: "hi" })).toEqual([400, "only an agent session takes a first message"]);
    expect(await refused({ kind: "my-glm", resume: conv })).toEqual([400, "only Claude Code, Antigravity or Codex can resume a conversation"]);
    // Saying which built-in kind it runs changes what it's allowed and how it's listed, not how it starts.
    writeFileSync(file, JSON.stringify({ kinds: [{ ...mine, kind: "claude-glm" }] }));
    expect((await kinds()).find((k) => k.id === "my-glm")).toEqual({ id: "my-glm", label: "My GLM", available: true, harness: "glm" });
    const r = await startKind("my-glm", "k-mine", "fake-claude size=", { resume: conv, prompt: "hi" });
    expect(r.text).toContain(`args:[--flag --resume ${conv} -- hi]`);
    expect(r.text).not.toContain("mcp-config"); // its command brings what Claude Code needs, as before
    const sessions: any[] = await (await kApi("/sessions")).json();
    // It keeps its own id as its kind; harness and pill say which built-in kind it runs as.
    expect(sessions.find((x) => x.name === r.name)).toMatchObject({ kind: "my-glm", label: "My GLM", harness: "glm", pill: { harness: "glm", text: "My GLM" } });
    expect(JSON.parse(readFileSync(join(kTmp, "session-kinds.json"), "utf8"))[r.name]).toBe("my-glm");
    // A model and an effort are still for built-in Claude Code, Antigravity, or Codex alone: they wouldn't reach this command.
    expect(await refused({ kind: "my-glm", model: "opus" })).toEqual([400, "only Claude Code, Antigravity or Codex takes a model"]);
    // A kind that isn't Claude Code makes the file wrong, as a whole.
    writeFileSync(file, JSON.stringify({ kinds: [{ ...mine, kind: "shell" }] }));
    expect((await kinds()).find((k) => k.id === "kinds.json")?.note).toContain('can run as only "claude", "claude-glm", or "antigravity"');
    rmSync(file);
  }, 30000);
});

// blimp names Claude sessions itself (names.ts), with a stand-in claude first on this blimpd's PATH:
// it records its arguments and what it got on stdin, one pair of files per call, and answers with
// whatever the answer file says.
describe("names", () => {
  const nTmp = mkdtempSync(join(tmpdir(), "blimp-names-"));
  const nSock = join(nTmp, "blimpd.sock");
  const nClaude = join(nTmp, "claude");
  const nBin = join(nTmp, "bin");
  const calls = join(nTmp, "calls");
  const answer = join(nTmp, "answer");
  let nServer: ReturnType<typeof Bun.spawn>;
  let nToken = "";
  const list = async () => (await (await fetch("http://blimpd/sessions", { unix: nSock, headers: { Authorization: `Bearer ${nToken}` } } as any)).json()) as any[];
  const titleOf = async (name: string) => (await list()).find((s) => s.name === name)?.title;
  const stdins = () => readdirSync(calls).filter((f) => f.endsWith(".stdin")).map((f) => readFileSync(join(calls, f), "utf8"));
  const T = new Date().toISOString();
  const tline = (o: object) => JSON.stringify({ timestamp: T, ...o }) + "\n";
  const user = (uuid: string, text: string) => tline({ type: "user", uuid, message: { role: "user", content: text } });
  const said = (uuid: string, text: string) => tline({ type: "assistant", uuid, message: { role: "assistant", content: [{ type: "text", text }] } });

  // A session that looks like Claude to this blimpd: its pid has a status file naming a transcript.
  async function fakeClaude(suffix: string, sessionId: string, lines: string[]) {
    const name = await shSession(suffix, ["sh", "-c", "exec cat"]);
    const pid = parseZmxList(zmx("list").stdout.toString()).find((s) => s.name === name)!.pid;
    writeFileSync(join(nClaude, "projects", "p", `${sessionId}.jsonl`), lines.join(""));
    writeFileSync(join(nClaude, "sessions", `${pid}.json`), JSON.stringify({ sessionId, cwd: tmp, status: "idle" }));
    return name;
  }

  beforeAll(async () => {
    for (const d of [nBin, calls, join(nClaude, "sessions"), join(nClaude, "projects", "p")]) mkdirSync(d, { recursive: true });
    writeFileSync(
      join(nBin, "claude"),
      `#!/bin/sh
n="$(date +%s%N)-$$"
printf '%s\\n' "$@" > "${calls}/$n.argv"
cat > "${calls}/$n.stdin"
cat "${answer}"
`,
    );
    chmodSync(join(nBin, "claude"), 0o755);
    writeFileSync(answer, "Mobile App Fixes\n");
    nServer = Bun.spawn([process.execPath, join(import.meta.dir, "..", "src", "main.ts"), "serve"], {
      env: { ...env, BLIMPD_SOCKET: nSock, CLAUDE_CONFIG_DIR: nClaude, SHELL: fakeShell, PATH: `${nBin}:${env.PATH}` },
      stdout: "ignore",
      stderr: "inherit",
    });
    await until(() => {
      try {
        return statSync(nSock).isSocket() && (nToken = readFileSync(join(nTmp, "token"), "utf8").trim());
      } catch {
        return false;
      }
    }, "the names blimpd to start");
  });

  afterAll(() => {
    nServer?.kill();
    rmSync(nTmp, { recursive: true, force: true });
  });

  test("a session gets the model's name; the conversation goes on stdin, never in the arguments", async () => {
    const sid = "55555555-5555-5555-5555-555555555555";
    const name = await fakeClaude("n1", sid, [user("u1", "make the mobile app login work again"), said("a1", "Fixed the token refresh.")]);
    expect(await titleOf(name)).toBe("make the mobile app login work again");
    await until(async () => (await titleOf(name)) === "Mobile App Fixes", "the name in the session list", 15000);
    const [argv] = readdirSync(calls).filter((f) => f.endsWith(".argv")).map((f) => readFileSync(join(calls, f), "utf8"));
    expect(argv.split("\n").slice(0, -1)).toEqual(["-p", "--model", "haiku", "--no-session-persistence", "--strict-mcp-config", "--tools", "", "--max-turns", "1", "--settings", '{"disableAllHooks":true}']);
    expect(argv).not.toContain("mobile app");
    expect(stdins()[0]).toContain("make the mobile app login work again");
    expect(stdins()[0]).toContain("Fixed the token refresh.");
    const file = join(nTmp, "names.json");
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(JSON.parse(readFileSync(file, "utf8"))[sid]).toMatchObject({ name: "Mobile App Fixes", prompts: 1 });
  }, 20000);

  test("an answer that isn't a name leaves the old title", async () => {
    writeFileSync(answer, "Here is a name: Fixing The Mobile App Login Flow Today\n");
    const sid = "66666666-6666-6666-6666-666666666666";
    const name = await fakeClaude("n2", sid, [user("u1", "look at the billing page"), tline({ type: "ai-title", aiTitle: "Billing page review" }), said("a1", "ok")]);
    await until(() => stdins().some((t) => t.includes("look at the billing page")), "the call for the second session", 15000);
    await Bun.sleep(500);
    expect(await titleOf(name)).toBe("Billing page review");
    expect(JSON.parse(readFileSync(join(nTmp, "names.json"), "utf8"))[sid]).toBeUndefined();
  }, 20000);

  // The project paragraphs (digests.ts) come with the session list, for the folders with sessions running.
  test("the events socket carries each running folder's paragraph", async () => {
    await fakeClaude("n4", "88888888-8888-8888-8888-888888888888", [user("u1", "write the docs"), said("a1", "Wrote them.")]);
    const dir = (await list()).find((s) => s.sessionId === "88888888-8888-8888-8888-888888888888")!.dir;
    const d = { text: "[The docs](1) are written.", sessions: ["x"], at: 5, key: "k" };
    writeFileSync(join(nTmp, "digests.json"), JSON.stringify({ [dir]: d, "/nowhere": { ...d, text: "gone" } }));
    const ws = new WebSocket(`ws+unix://${nSock}:/events?token=${nToken}`);
    const got: any[] = [];
    ws.onmessage = (e) => got.push(JSON.parse(String(e.data)));
    try {
      const m = await until(() => got.find((x) => x.type === "sessions" && x.digests?.[dir]), "the paragraph on the events socket");
      expect(m.digests).toEqual({ [dir]: { text: "[The docs](1) are written.", sessions: ["x"], at: 5 } });
    } finally {
      ws.close();
    }
  }, 20000);

  // The return card (recaps.ts): written by the model on request, kept until Claude replies again.
  test("GET /sessions/<name>/recap: the model's goal, done, doing, stuck and next (and open for older apps), the same until a new reply lands", async () => {
    writeFileSync(answer, "GOAL | Fix the phone login\nDONE | Token refresh fixed\nSTUCK | Waiting on you: approve the deploy\nNEXT | Release it\n");
    const sid = "99999999-9999-4999-8999-999999999999";
    const lines = [user("u1", "fix the phone login"), said("a1", "Fixed."), user("u2", "add tests"), said("a2", "Added."), user("u3", "ship it"), said("a3", "Shipping.")];
    const name = await fakeClaude("n5", sid, lines);
    const recapCalls = () => stdins().filter((t) => t.includes("coming back to this Claude Code session")).length;
    const get = (n: string, q = "") => fetch(`http://blimpd/sessions/${n}/recap${q}`, { unix: nSock, headers: { Authorization: `Bearer ${nToken}` } } as any);
    const r = await get(name, "?min=3");
    expect(r.status).toBe(200);
    const card = await r.json();
    expect(card).toMatchObject({ goal: "Fix the phone login", done: ["Token refresh fixed"], doing: [], stuck: ["Waiting on you: approve the deploy"], next: ["Release it"], open: ["Waiting on you: approve the deploy", "Release it"] });
    expect(recapCalls()).toBe(1);
    expect(await (await get(name)).json()).toEqual(card);
    expect(recapCalls()).toBe(1);
    expect(statSync(join(nTmp, "recaps.json")).mode & 0o777).toBe(0o600);
    expect(await (await get(name, "?min=4")).json()).toEqual({ error: "Not enough to recap yet" });
    appendFileSync(join(nClaude, "projects", "p", `${sid}.jsonl`), said("a4", "Released v0.2.20."));
    expect((await get(name)).status).toBe(200);
    expect(recapCalls()).toBe(2);
    expect(stdins().find((t) => t.includes("coming back") && t.includes("Released v0.2.20."))).toBeDefined();
    expect((await get(`${tag}-nope`)).status).toBe(404);
  }, 20000);

  test('nothing is called with "names": false, and Claude\'s titles show again', async () => {
    writeFileSync(join(nTmp, "config.json"), JSON.stringify({ names: false }));
    writeFileSync(answer, "Should Not Show\n");
    const before = stdins().length;
    const name = await fakeClaude("n3", "77777777-7777-7777-7777-777777777777", [user("u1", "tidy the readme"), said("a1", "done")]);
    await Bun.sleep(6000); // past the next naming check
    expect(stdins().length).toBe(before);
    const sessions = await list();
    expect(sessions.find((s) => s.name === name)?.title).toBe("tidy the readme");
    expect(sessions.find((s) => s.sessionId === "55555555-5555-5555-5555-555555555555")?.title).toBe("make the mobile app login work again");
    const r = await fetch(`http://blimpd/sessions/${name}/recap`, { unix: nSock, headers: { Authorization: `Bearer ${nToken}` } } as any);
    expect([r.status, await r.json()]).toEqual([404, { error: "Recaps are off" }]);
    expect(stdins().length).toBe(before);
  }, 20000);
});

describe("runs", () => {
  // A stand-in Claude, in a folder inside home (runs start in its folder, which must be in home):
  // it echoes each line it reads, so what was typed into it shows on its screen.
  const LOOP = `while IFS= read -r l; do printf 'got:%s\\n' "$l"; done`;
  const claudeDir = join(tmp, "claude");
  const T = new Date().toISOString();
  const tline = (o: object) => JSON.stringify({ timestamp: T, isSidechain: false, ...o }) + "\n";
  const asked = (text: string) => tline({ type: "user", uuid: "u", message: { role: "user", content: text } });
  const said = (text: string) => tline({ type: "assistant", uuid: "a", message: { role: "assistant", content: [{ type: "text", text }] } });
  const listed = async (name: string) => ((await (await api("/sessions")).json()) as any[]).find((s) => s.name === name);
  const post = (path: string, body?: object) => api(path, { method: "POST", ...(body && { body: JSON.stringify(body) }) });

  async function fakeClaude(suffix: string, sessionId: string, lines: string[]) {
    const dir = join(homeDir, `${tag}-${suffix}`);
    mkdirSync(dir, { recursive: true });
    const name = await shSession(suffix, ["sh", "-c", LOOP]);
    const pid = parseZmxList(zmx("list").stdout.toString()).find((s) => s.name === name)!.pid;
    mkdirSync(join(claudeDir, "sessions"), { recursive: true });
    mkdirSync(join(claudeDir, "projects", "p"), { recursive: true });
    writeFileSync(join(claudeDir, "projects", "p", `${sessionId}.jsonl`), lines.join(""));
    writeFileSync(join(claudeDir, "sessions", `${pid}.json`), JSON.stringify({ sessionId, cwd: dir, status: "idle" }));
    return { name, dir };
  }

  test("the commands in Claude's latest reply are on its session", async () => {
    const { name } = await fakeClaude("run1", "a1a1a1a1-a1a1-4a1a-8a1a-a1a1a1a1a1a1", [asked("how do I test it?"), said("Run:\n```bash\n$ bun test\n```\nor `npm test`.")]);
    expect((await until(() => listed(name), "the session")).runnable).toEqual(["npm test", "bun test"]);
  });

  test("POST /runs runs the command in its own session in Claude's folder; its exit code is listed and its screen stays", async () => {
    const { name: parent, dir } = await fakeClaude("run2", "a2a2a2a2-a2a2-4a2a-8a2a-a2a2a2a2a2a2", []);
    const r = await post("/runs", { session: parent, command: "pwd; echo out-$((40+2)); exit 3" });
    expect(r.status).toBe(201);
    const { name } = await r.json();
    made.push(name);
    const s = await until(async () => {
      const x = await listed(name);
      return x?.run?.exit !== undefined && x;
    }, "the run to end");
    expect(s).toMatchObject({ kind: "run", label: "Run", dir, title: "pwd; echo out-$((40+2)); exit 3" });
    expect(s.run).toEqual({ command: "pwd; echo out-$((40+2)); exit 3", parent, cwd: dir, startedAt: expect.any(Number), endedAt: expect.any(Number), exit: 3 });
    expect(s.run.endedAt).toBeGreaterThanOrEqual(s.run.startedAt);
    for (const f of [`${name}.json`, `${name}.end.json`]) expect(statSync(join(tmp, "runs", f)).mode & 0o777).toBe(0o600);
    expect(statSync(join(tmp, "runs")).mode & 0o777).toBe(0o700);
    // Its screen: the command, what it printed, the exit line, then a login shell that stays on.
    const v = await socket(`/sessions/${name}/attach?cols=120&rows=30`);
    await until(() => v.text.includes("fake-shell size="), "the shell after the run");
    const screen = zmx("history", name).stdout.toString();
    expect(screen).toContain(`$ pwd; echo out-$((40+2)); exit 3\n── output ──\n${dir}\nout-42\n`);
    expect(screen).toContain("── exit 3 ──");
    v.ws.close();
    expect(zmxNames()).toContain(name);
  }, 15000);

  test("Send result to Claude types the exit code and the output into the Claude session; not before the run ends, nor while Claude asks", async () => {
    const sid = "a3a3a3a3-a3a3-4a3a-8a3a-a3a3a3a3a3a3";
    const { name: parent } = await fakeClaude("run3", sid, []);
    const viewer = await socket(`/sessions/${parent}/attach?cols=200&rows=40`);
    const { name } = await (await post("/runs", { session: parent, command: "echo first; echo second" })).json();
    made.push(name);
    await until(async () => (await listed(name))?.run?.exit === 0, "the run to end");
    // Claude asks something: refused, with what to do.
    mkdirSync(join(tmp, "status"), { recursive: true });
    const status = join(tmp, "status", `${parent}.json`);
    writeFileSync(status, JSON.stringify({ state: "waiting", at: Date.now(), sessionId: sid, event: "PermissionRequest",
      prompt: { kind: "permission", tool: "Bash", summary: "Ran `ls`", options: ["Yes", "No"], keys: ["1", "\x1b"], answerable: true } }));
    const busy = await post(`/runs/${name}/send`);
    expect([busy.status, (await busy.json()).error]).toEqual([409, "Claude is asking something. Answer it first."]);
    rmSync(status);
    expect((await post(`/runs/${name}/send`)).status).toBe(204);
    await until(() => viewer.text.includes("got:second"), "the result typed into Claude's session");
    // A paste (the terminal echoes it as it comes), then Enter.
    expect(viewer.text).toContain("\x1b[200~[blimp run] `echo first; echo second` finished with exit 0. Last lines of its output:\r\ngot:```\r\ngot:first\r\ngot:second\r\n");
    viewer.ws.close();
    // One still running can't be sent yet.
    const { name: slow } = await (await post("/runs", { session: parent, command: "sleep 30" })).json();
    made.push(slow);
    await until(async () => (await listed(slow))?.run, "the slow run");
    const early = await post(`/runs/${slow}/send`);
    expect([early.status, (await early.json()).error]).toEqual([400, "the run hasn't ended yet"]);
  }, 20000);

  test("Ctrl-C stops the command, not the run: its exit code is 130 and the session and its shell stay", async () => {
    const { name: parent } = await fakeClaude("run5", "a5a5a5a5-a5a5-4a5a-8a5a-a5a5a5a5a5a5", []);
    const { name } = await (await post("/runs", { session: parent, command: "sleep 30" })).json();
    made.push(name);
    const v = await socket(`/sessions/${name}/attach?cols=120&rows=30`);
    await until(() => v.text.includes("── output ──"), "the run to start");
    await Bun.sleep(200);
    // zmx passes a client's keys to the session only while that client "leads" it, and a client takes the
    // lead only by typing a printable key; a Ctrl-C alone from a client that doesn't lead is dropped. On
    // zmx 0.5 a client that attaches as the one that started the session leaves sometimes doesn't lead
    // (3 in 10 here; zmx 0.8.1, which install.sh installs, 15 in 15). That's zmx, not the run: a key first.
    type(v.ws, "x");
    await Bun.sleep(100);
    type(v.ws, "\x03");
    await until(async () => (await listed(name))?.run?.exit === 130, "exit 130");
    await until(() => v.text.includes("fake-shell size="), "the shell after the run");
    expect(v.text).toContain("── exit 130 ──");
    v.ws.close();
    expect(zmxNames()).toContain(name);
  }, 15000);

  test("POST /runs checks the command and the session (Claude must run there); a run or session that isn't there is 404", async () => {
    const { name: parent } = await fakeClaude("run4", "a4a4a4a4-a4a4-4a4a-8a4a-a4a4a4a4a4a4", []);
    expect((await post("/runs", { command: "ls" })).status).toBe(400);
    for (const command of ["", " ", "x".repeat(4001), 7]) expect((await post("/runs", { session: parent, command })).status).toBe(400);
    expect((await post("/runs", { session: `${tag}-nope`, command: "ls" })).status).toBe(404);
    // A session with no Claude in it can't take the result back.
    const shell = await shSession("run4sh", ["sh", "-c", LOOP]);
    const r = await post("/runs", { session: shell, command: "ls" });
    expect([r.status, (await r.json()).error]).toEqual([400, `Claude isn't running in ${shell}`]);
    expect((await post(`/runs/${tag}-nope/send`)).status).toBe(404);
    // A session blimpd didn't start as a run isn't one.
    expect((await post(`/runs/${parent}/send`)).status).toBe(404);
  });
});

// Secrets given to sessions (secrets.ts), on a blimpd of its own whose socket folder is in its home
// folder, as ~/.blimp is: so the fs routes could reach the secrets folder if they weren't refused.
describe("secrets", () => {
  const sHome = realpathSync(mkdtempSync(join(tmpdir(), "bsec-")));
  const sDir = join(sHome, ".blimp");
  const sSock = join(sDir, "blimpd.sock");
  const sClaude = join(sHome, "claude");
  const secrets = join(sDir, "secrets");
  const VALUE = "sk-live-0123456789abcdef";
  let sServer: ReturnType<typeof Bun.spawn>;
  let sToken = "";
  const sApi = (path: string, init: RequestInit = {}, t = sToken) =>
    fetch(`http://blimpd${path}`, { ...init, unix: sSock, headers: { Authorization: `Bearer ${t}`, ...(init.headers as any) } } as any);
  const put = (name: string, body: unknown, t?: string) => sApi(`/secrets/${name}`, { method: "PUT", body: JSON.stringify(body) }, t);
  const tell = (name: string, body: unknown) => sApi(`/secrets/${name}/tell`, { method: "POST", body: JSON.stringify(body) });
  const q = (p: string) => encodeURIComponent(p);

  // A session that looks like Claude to this blimpd, echoing each line it gets (ESC shown as ~).
  async function fakeClaude(suffix: string, sessionId: string) {
    const name = await shSession(suffix, ["sh", "-c", `while IFS= read -r l; do printf 'got:%s\\n' "$(printf %s "$l" | tr '\\033' '~')"; done`]);
    const pid = parseZmxList(zmx("list").stdout.toString()).find((s) => s.name === name)!.pid;
    mkdirSync(join(sClaude, "sessions"), { recursive: true });
    writeFileSync(join(sClaude, "sessions", `${pid}.json`), JSON.stringify({ sessionId, cwd: sHome, status: "idle" }));
    return name;
  }
  // What the session shows, from an attach socket at 300 columns (fewer wrapped lines).
  async function view(name: string) {
    const v = { text: "", ws: new WebSocket(`ws+unix://${sSock}:/sessions/${name}/attach?cols=300&rows=40&token=${sToken}`) };
    v.ws.binaryType = "arraybuffer";
    v.ws.onmessage = (e) => (v.text += typeof e.data === "string" ? "" : new TextDecoder().decode(e.data));
    await new Promise((res, rej) => ((v.ws.onopen = res), (v.ws.onerror = () => rej(new Error("attach failed")))));
    return v;
  }

  beforeAll(async () => {
    mkdirSync(sDir, { mode: 0o700 });
    writeFileSync(join(sDir, "config.json"), JSON.stringify({ names: false }));
    sServer = Bun.spawn([process.execPath, join(import.meta.dir, "..", "src", "main.ts"), "serve"], {
      env: { ...env, HOME: sHome, BLIMPD_SOCKET: sSock, CLAUDE_CONFIG_DIR: sClaude, SHELL: fakeShell, PATH: `${fakeBin}:${env.PATH}` },
      stdout: "ignore",
      stderr: "inherit",
    });
    await until(() => {
      try {
        return statSync(sSock).isSocket() && (sToken = readFileSync(join(sDir, "token"), "utf8").trim());
      } catch {
        return false;
      }
    }, "the secrets blimpd to start");
  });

  afterAll(() => {
    sServer?.kill();
    rmSync(sHome, { recursive: true, force: true });
  });

  test("PUT /secrets/<NAME>: 600 in a 700 folder, no temp file left, never returned; 400 for a bad name or value; GET lists names and times; DELETE takes it out", async () => {
    for (const bad of ["", "x".repeat(16385), "a\0b", 42, undefined]) expect((await put("API_KEY", { value: bad })).status).toBe(400);
    for (const bad of ["1KEY", "MY-KEY", "a%20b", "%2E%2E%2Ftoken"]) expect((await put(bad, { value: VALUE })).status).toBe(400);
    expect((await sApi("/secrets/API_KEY", { method: "PUT", body: "not json" })).status).toBe(400);
    expect(existsSync(secrets)).toBe(false);

    const ok = await put("API_KEY", { value: VALUE });
    expect(ok.status).toBe(204);
    expect(await ok.text()).toBe("");
    expect(readFileSync(join(secrets, "API_KEY"), "utf8")).toBe(VALUE);
    expect(statSync(join(secrets, "API_KEY")).mode & 0o777).toBe(0o600);
    expect(statSync(secrets).mode & 0o777).toBe(0o700);
    expect(readdirSync(secrets)).toEqual(["API_KEY"]); // no temp file left
    const list = await (await sApi("/secrets")).text();
    expect(list).not.toContain(VALUE);
    expect(JSON.parse(list)).toEqual([{ name: "API_KEY", mtime: Math.floor(statSync(join(secrets, "API_KEY")).mtimeMs) }]);

    expect((await sApi("/secrets/API_KEY", { method: "DELETE" })).status).toBe(204);
    expect(existsSync(join(secrets, "API_KEY"))).toBe(false);
    expect(await (await sApi("/secrets")).json()).toEqual([]);
  });

  test("the fs api never deletes or moves blimpd's own socket, so new connections still get in", async () => {
    const del = await sApi(`/fs/file?path=${q(sSock)}`, { method: "DELETE" });
    expect(del.status).toBe(403);
    const mv = await sApi("/fs/rename", { method: "POST", body: JSON.stringify({ from: sSock, to: join(sDir, "moved.sock") }) });
    expect(mv.status).toBe(403);
    expect(statSync(sSock).isSocket()).toBe(true);
    expect(existsSync(join(sDir, "moved.sock"))).toBe(false);
    expect((await sApi("/health")).status).toBe(200); // a new connection
  });

  test("the fs api never serves, archives or replaces a secret, for the Mac or the phone", async () => {
    const phone = "feed".repeat(16);
    writeFileSync(join(sDir, "phone-token"), phone, { mode: 0o600 });
    try {
      expect((await put("DB_PASSWORD", { value: VALUE }, phone)).status).toBe(204); // the phone can give one too
      const file = join(secrets, "DB_PASSWORD");
      for (const t of [sToken, phone]) {
        const r = await sApi(`/fs/file?path=${q(file)}`, {}, t);
        expect(r.status).toBe(403);
        expect(await r.text()).not.toContain(VALUE);
        for (const p of [file, secrets, sDir, sHome]) expect((await sApi(`/fs/download?path=${q(p)}`, {}, t)).status).toBe(403);
        for (const mode of ["replace", "new"]) {
          const target = mode === "new" ? join(secrets, "PLANTED") : file;
          expect((await sApi(`/fs/upload?path=${q(target)}&mode=${mode}`, { method: "PUT", body: "mine" }, t)).status).toBe(403);
        }
        expect((await sApi(`/fs/file?path=${q(file)}`, { method: "PUT", body: "mine" }, t)).status).toBe(403);
        for (const route of ["/fs/mkdir", "/fs/create"])
          expect((await sApi(route, { method: "POST", body: JSON.stringify({ path: join(secrets, "PLANTED") }) }, t)).status).toBe(403);
        // Nor renames, moves or deletes one, the secrets folder or the folders that hold it.
        expect((await sApi("/fs/rename", { method: "POST", body: JSON.stringify({ from: file, to: join(sHome, "out") }) }, t)).status).toBe(403);
        expect((await sApi("/fs/rename", { method: "POST", body: JSON.stringify({ from: secrets, to: join(sHome, "out") }) }, t)).status).toBe(403);
        writeFileSync(join(sHome, "plant"), "mine");
        expect((await sApi("/fs/rename", { method: "POST", body: JSON.stringify({ from: join(sHome, "plant"), to: join(secrets, "PLANTED") }) }, t)).status).toBe(403);
        for (const p of [file, secrets, sDir, sHome, join(sDir, "token")]) expect((await sApi(`/fs/file?path=${q(p)}`, { method: "DELETE" }, t)).status).toBe(403);
        // Nor lists its names.
        expect((await sApi(`/fs/list?path=${q(secrets)}`, {}, t)).status).toBe(403);
        expect((await sApi(`/fs/files?root=${q(secrets)}`, {}, t)).status).toBe(403);
      }
      expect(readFileSync(file, "utf8")).toBe(VALUE);
      expect(existsSync(join(secrets, "PLANTED"))).toBe(false);
    } finally {
      rmSync(join(sDir, "phone-token"));
    }
  });

  test("POST /secrets/<NAME>/tell types where the secret is into Claude, never the value; 404, 400 and 409 when it can't", async () => {
    expect((await put("GITHUB_TOKEN", { value: VALUE })).status).toBe(204);
    const sid = "e1e1e1e1-e1e1-4e1e-8e1e-e1e1e1e1e1e1";
    const name = await fakeClaude("secret1", sid);
    const shell = await shSession("secret2");
    const v = await view(name);
    try {
      expect((await tell("NOPE", { session: name })).status).toBe(404);
      expect((await tell("GITHUB_TOKEN", { session: `${tag}-nope` })).status).toBe(404);
      expect((await tell("GITHUB_TOKEN", {})).status).toBe(400);
      const notClaude = await tell("GITHUB_TOKEN", { session: shell });
      expect([notClaude.status, (await notClaude.json()).error]).toEqual([400, `Claude isn't running in ${shell}`]);

      // While Claude asks something, nothing is typed.
      mkdirSync(join(sDir, "status"), { recursive: true });
      const status = join(sDir, "status", `${name}.json`);
      writeFileSync(status, JSON.stringify({ state: "waiting", at: Date.now(), sessionId: sid, event: "PermissionRequest",
        prompt: { kind: "permission", tool: "Bash", summary: "Ran `ls`", options: ["Yes", "No"], keys: ["1", "\x1b"], answerable: true } }));
      const busy = await tell("GITHUB_TOKEN", { session: name });
      expect([busy.status, (await busy.json()).error]).toEqual([409, "Claude is asking something. Answer it first."]);
      rmSync(status);

      const ok = await tell("GITHUB_TOKEN", { session: name });
      expect(ok.status).toBe(204);
      const flat = () => v.text.replace(/\r\n/g, "");
      await until(() => flat().includes("Never print it, echo it, or put it in a file, a commit or a message."), "the note reached the session");
      expect(flat()).toContain("got:~[200~The secret GITHUB_TOKEN is saved in ~/.blimp/secrets/GITHUB_TOKEN (only you can read it).");
      expect(flat()).toContain('export GITHUB_TOKEN="$(cat ~/.blimp/secrets/GITHUB_TOKEN)" && your-command');
      expect(v.text).not.toContain(VALUE);
    } finally {
      v.ws.close();
    }
  }, 20000);
});

describe("assistant", () => {
  const dir = join(tmp, "assistant");
  const screen = () => flat(zmx("history", "assistant").stdout.toString());

  test("on: blimpd starts a session named assistant in its folder, in default mode; killed, it's back, continuing once there's a conversation; off ends it", async () => {
    made.push("assistant");
    expect((await cli(["assistant", "status"])).out).toBe("The assistant is off.");
    expect((await cli(["assistant", "on"])).code).toBe(0);
    await until(() => zmxNames().includes("assistant") && screen().includes("--permission-mode default]"), "the assistant session", 15000);
    expect(screen()).not.toContain("--continue");
    expect(JSON.parse(readFileSync(join(tmp, "config.json"), "utf8"))).toMatchObject({ names: false, assistant: true });
    expect(readFileSync(join(dir, "CLAUDE.md"), "utf8")).toStartWith("@blimp.md\n");
    expect(JSON.parse(readFileSync(join(dir, ".claude", "settings.json"), "utf8")).permissions.defaultMode).toBe("default");
    expect((await cli(["assistant", "status"])).out).toBe(`The assistant is on and running (session assistant, in ${dir}).`);

    // A conversation now, the user's own CLAUDE.md, and an old blimp.md: then it stops.
    const folder = join(tmp, "claude", "projects", projectFolderName(realpathSync(dir)));
    mkdirSync(folder, { recursive: true });
    writeFileSync(join(folder, "c3c3c3c3-c3c3-4c3c-8c3c-c3c3c3c3c3c3.jsonl"), "");
    writeFileSync(join(dir, "CLAUDE.md"), "@blimp.md\nmine\n");
    writeFileSync(join(dir, "blimp.md"), "old");
    zmx("kill", "assistant", "--force");
    await until(() => zmxNames().includes("assistant") && screen().includes("--permission-mode default --continue]"), "the assistant back, continuing", 15000);
    expect(readFileSync(join(dir, "CLAUDE.md"), "utf8")).toBe("@blimp.md\nmine\n");
    expect(readFileSync(join(dir, "blimp.md"), "utf8")).toStartWith("# The blimp assistant");

    expect((await cli(["assistant", "off"])).code).toBe(0);
    expect(zmxNames()).not.toContain("assistant");
    await Bun.sleep(6000); // more than a tick: it stays off
    expect(zmxNames()).not.toContain("assistant");
    expect((await cli(["assistant", "status"])).out).toBe("The assistant is off.");
    expect(await cli(["assistant", "maybe"])).toMatchObject({ code: 1, err: "blimpd assistant: usage: blimpd assistant on | off | status" });
  }, 45000);

  test("GET and PUT /assistant: the switch and, while it runs, the session's name; off ends it; the events socket says so on connect and when it changes", async () => {
    made.push("assistant");
    const put = (on: unknown) => api("/assistant", { method: "PUT", body: JSON.stringify({ on }) });
    const e = await socket("/events");
    const told = () => e.messages.filter((m) => m.type === "assistant").map((m) => m.on);
    try {
      await until(() => told().length === 1, "the assistant message on connect");
      expect(told()).toEqual([false]);
      expect(await (await api("/assistant")).json()).toEqual({ on: false });
      for (const bad of ["yes", 1, null]) expect((await put(bad)).status).toBe(400);
      expect((await api("/assistant", { method: "PUT", body: "{}" })).status).toBe(400);

      expect((await put(true)).status).toBe(204);
      expect(JSON.parse(readFileSync(join(tmp, "config.json"), "utf8"))).toMatchObject({ names: false, assistant: true });
      await until(() => told().at(-1) === true, "the assistant message saying it's on", 3000);
      await until(async () => (await (await api("/assistant")).json()).session === "assistant", "GET /assistant to name the session", 15000);
      expect(await (await api("/assistant")).json()).toEqual({ on: true, session: "assistant" });

      expect((await put(false)).status).toBe(204);
      expect(zmxNames()).not.toContain("assistant");
      expect(await (await api("/assistant")).json()).toEqual({ on: false });
      await until(() => told().at(-1) === false, "the assistant message saying it's off", 3000);
      expect(told()).toEqual([false, true, false]);
    } finally {
      e.ws.close();
      await put(false);
    }
  }, 30000);

  test("the assistant's folder is never one of the recent folders, even when it was opened as one", async () => {
    mkdirSync(dir, { recursive: true });
    // An opened folder skips the temp-folder check that a transcript's folder gets, so this one would show.
    addOpened(dir, Date.now(), join(tmp, "opened.json"));
    const recent = ((await (await api("/folders/recent")).json()) as { dir: string }[]).map((f) => f.dir);
    expect(recent).not.toContain(dir);
    expect(recent).not.toContain(realpathSync(dir));
  });
});

describe("hidden folders", () => {
  test("a hidden folder leaves the recent folders, shown again it comes back, and starting a session in one shows it", async () => {
    const dir = join(homeDir, `${tag}-hide`);
    mkdirSync(dir, { recursive: true });
    // Claude was used there: a transcript whose cwd is the folder makes it a recent folder.
    const folder = join(tmp, "claude", "projects", dir.replace(/[^A-Za-z0-9]/g, "-"));
    mkdirSync(folder, { recursive: true });
    writeFileSync(join(folder, "55555555-5555-5555-5555-555555555555.jsonl"), JSON.stringify({ type: "user", cwd: dir }) + "\n");
    const recent = async () => ((await (await api("/folders/recent")).json()) as { dir: string }[]).map((f) => f.dir);
    const hide = (hidden: boolean, d: unknown = dir) => api("/folders/hidden", { method: "POST", body: JSON.stringify({ dir: d, hidden }) });

    expect(await recent()).toContain(dir);
    expect(await (await hide(true)).json()).toEqual([dir]);
    expect(await (await api("/folders/hidden")).json()).toEqual([dir]);
    expect(await recent()).not.toContain(dir);
    expect(await (await hide(false)).json()).toEqual([]);
    expect(await recent()).toContain(dir);

    await hide(true);
    const r = await api("/sessions", { method: "POST", body: JSON.stringify({ dir, name: "unhide" }) });
    expect(r.status).toBe(201);
    made.push((await r.json()).name);
    expect(await (await api("/folders/hidden")).json()).toEqual([]);

    expect((await hide(true, 5)).status).toBe(400);
    expect((await api("/folders/hidden", { method: "POST", body: JSON.stringify({ dir }) })).status).toBe(400);
  }, 15000);
});

describe("opened folders", () => {
  test("a folder opened from the phone joins the recent folders and shows a hidden one again; only a folder inside home", async () => {
    const dir = join(homeDir, `${tag}-opened`);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "file.txt"), "x");
    const open = (d: unknown) => api("/folders/opened", { method: "POST", body: JSON.stringify({ dir: d }) });
    const dirs = (list: unknown) => (list as { dir: string }[]).map((f) => f.dir);

    await api("/folders/hidden", { method: "POST", body: JSON.stringify({ dir, hidden: true }) });
    const r = await open(dir);
    expect(r.status).toBe(200);
    expect(dirs(await r.json())).toContain(dir);
    expect(await (await api("/folders/hidden")).json()).not.toContain(dir);
    expect(dirs(await (await api("/folders/recent")).json())).toContain(dir);
    expect(statSync(join(tmp, "opened.json")).mode & 0o777).toBe(0o600);

    // A trailing slash is the same folder, not another entry.
    const slash = await open(dir + "/");
    expect(slash.status).toBe(200);
    const listed = dirs(await slash.json());
    expect(listed).toContain(dir);
    expect(listed).not.toContain(dir + "/");

    for (const bad of [undefined, 5, "relative/dir", join(dir, "missing"), join(dir, "file.txt"), tmpdir()]) {
      expect((await open(bad)).status).toBe(400);
    }
  }, 15000);
});

describe("push", () => {
  test("a phone asks for notifications with its device token, at most 5 are kept, and it can stop", async () => {
    const device = (token: unknown, env: unknown = "production", method = "POST") => api("/push/device", { method, body: JSON.stringify({ token, env }) });
    const stored = () => JSON.parse(readFileSync(join(tmp, "push.json"), "utf8")).devices.map((d: { token: string }) => d.token[0]);
    expect((await device("a".repeat(64))).status).toBe(204);
    expect(statSync(join(tmp, "push.json")).mode & 0o777).toBe(0o600);
    for (const c of "bcdef") await device(c.repeat(64), "development");
    expect(stored()).toEqual(["f", "e", "d", "c", "b"]);
    expect((await device("f".repeat(64), undefined, "DELETE")).status).toBe(204);
    expect(stored()).toEqual(["e", "d", "c", "b"]);
    expect((await device("xyz")).status).toBe(400);
    expect((await device("a".repeat(64), "staging")).status).toBe(400);
    expect((await api("/push/device", { method: "POST", body: "null" })).status).toBe(400);
  });
});

describe("widgets", () => {
  const phoneFile = join(tmp, "phone-token");
  const phone = "beef".repeat(16);
  const key = widgetKey(phone);
  const withToken = (t: string, path: string, init: RequestInit = {}) => api(path, { ...init, headers: { Authorization: `Bearer ${t}` } }, false);

  test("GET /widget: the counts and rows, with the widget key or the phone's or the Mac's token", async () => {
    writeFileSync(phoneFile, phone);
    try {
      for (const t of [key, phone, token]) {
        const r = await withToken(t, "/widget");
        expect(r.status).toBe(200);
        const w = await r.json();
        expect(Object.keys(w.counts).sort()).toEqual(["needs", "new", "working"]);
        expect(Array.isArray(w.rows)).toBe(true);
        expect(typeof w.at).toBe("number");
      }
    } finally {
      rmSync(phoneFile, { force: true });
    }
  });

  test("the widget key reads GET /widget and nothing else", async () => {
    writeFileSync(phoneFile, phone);
    try {
      expect((await withToken(key, "/sessions")).status).toBe(401);
      expect((await withToken(key, "/widget/key")).status).toBe(401);
      expect((await withToken(key, "/health")).status).toBe(401);
      const push = JSON.stringify({ token: "ab".repeat(50), env: "production" });
      expect((await withToken(key, "/push/widget", { method: "POST", body: push })).status).toBe(401);
      expect((await withToken(key, "/widget", { method: "POST" })).status).toBe(401);
      // No WebSocket either: its upgrade gets the 401, and the socket closes without opening.
      expect((await api(`/events?token=${key}`, {}, false)).status).toBe(401);
      const s = { opened: false, closed: false, messages: [] as unknown[] };
      const w = new WebSocket(`ws+unix://${sock}:/events?token=${key}`);
      w.onopen = () => (s.opened = true);
      w.onmessage = (e) => s.messages.push(e.data);
      w.onclose = () => (s.closed = true);
      await until(() => s.closed, "the widget key's socket to close");
      expect(s.opened).toBe(false);
      expect(s.messages).toEqual([]);
    } finally {
      rmSync(phoneFile, { force: true });
    }
  });

  test("GET /widget/key gives the phone its widget key; pairing again changes it; with no phone paired, 404", async () => {
    writeFileSync(phoneFile, phone);
    try {
      expect(await (await withToken(phone, "/widget/key")).json()).toEqual({ key });
      const again = "f00d".repeat(16);
      writeFileSync(phoneFile, again);
      expect(await (await withToken(again, "/widget/key")).json()).toEqual({ key: widgetKey(again) });
      // the old key no longer reads anything
      expect((await withToken(key, "/widget")).status).toBe(401);
    } finally {
      rmSync(phoneFile, { force: true });
    }
    expect((await api("/widget/key")).status).toBe(404);
  });

  test("POST and DELETE /push/widget keep the widgets' push tokens in push.json, beside the devices", async () => {
    const widget = (t: unknown, env: unknown = "production", method = "POST") => api("/push/widget", { method, body: JSON.stringify({ token: t, env }) });
    const file = () => JSON.parse(readFileSync(join(tmp, "push.json"), "utf8"));
    expect((await widget("ab".repeat(50))).status).toBe(204);
    expect(file().widgets.map((w: { token: string }) => w.token)).toEqual(["ab".repeat(50)]);
    expect(statSync(join(tmp, "push.json")).mode & 0o777).toBe(0o600);
    expect((await widget("ab".repeat(50), undefined, "DELETE")).status).toBe(204);
    expect(file().widgets).toBeUndefined();
    expect((await widget("xyz")).status).toBe(400);
    expect((await widget("ab".repeat(50), "staging")).status).toBe(400);
    expect((await api("/push/widget", { method: "POST", body: "null" })).status).toBe(400);
  });
});

describe("visuals", () => {
  const phoneFile = join(tmp, "phone-token");
  const phone = "cafe".repeat(16);
  const page = () => readFileSync(join(import.meta.dir, "fixtures", "visual.html"), "utf8");
  const raw = (path: string, init: RequestInit = {}) => api(path, init, false);
  const show = (body: object) => api("/visuals", { method: "POST", body: JSON.stringify(body) });

  test("POST /visuals: a relative path is from the folder Claude is in, its own worktree for a session in one", async () => {
    const base = join(homeDir, `${tag}-vis`);
    const wt = join(base, ".claude", "worktrees", "v1");
    mkdirSync(wt, { recursive: true });
    writeFileSync(join(wt, "chart.html"), page());
    const name = `${tag}-vis-wt`;
    made.push(name);
    Bun.spawnSync([zmxPath(), "attach", name, "sh"], { env, cwd: base, stdin: "ignore", stdout: "ignore", stderr: "ignore" });
    await until(() => zmxNames().includes(name), `zmx session ${name}`);
    const pid = parseZmxList(zmx("list").stdout.toString()).find((s) => s.name === name)!.pid;
    mkdirSync(join(tmp, "claude", "sessions"), { recursive: true });
    writeFileSync(join(tmp, "claude", "sessions", `${pid}.json`), JSON.stringify({ sessionId: "5e5e5e5e-5e5e-4e5e-8e5e-5e5e5e5e5e5e", cwd: wt, status: "idle" }));
    const r = await show({ session: name, path: "chart.html", title: "From the worktree" });
    expect(r.status).toBe(201);
    const { id } = await r.json();
    expect(readFileSync(join(tmp, "visuals", id, "index.html"), "utf8")).toBe(page());
  });

  test("POST /visuals copies a session's page and tells the apps; GET /visuals/key gives each app its key", async () => {
    const name = await shSession("visual");
    writeFileSync(join(homeDir, "chart.html"), page());
    // The session runs in tmp, which isn't under home: an absolute path under home.
    const e = await socket("/events");
    await until(() => e.messages.find((m) => m.type === "sessions"), "the session list");
    const r = await show({ session: name, path: join(homeDir, "chart.html"), title: "Test results" });
    expect(r.status).toBe(201);
    const { id } = await r.json();
    expect(id).toMatch(/^[0-9a-f]{12}$/);
    const ev = await until(() => e.messages.find((m) => m.type === "visual"), "the visual event");
    expect(ev).toEqual({ type: "visual", id, title: "Test results", session: name, dir: realpathSync(tmp), source: join(homeDir, "chart.html"), at: ev.at });
    e.ws.close();
    expect(readFileSync(join(tmp, "visuals", id, "index.html"), "utf8")).toBe(page());

    expect(await (await api("/visuals/key")).json()).toEqual({ key: visualKey(token) });
    writeFileSync(phoneFile, phone);
    try {
      const r2 = await api("/visuals/key", { headers: { Authorization: `Bearer ${phone}` } }, false);
      expect(await r2.json()).toEqual({ key: visualKey(phone) });
    } finally {
      rmSync(phoneFile, { force: true });
    }
  });

  test("POST /visuals refuses what it can't show, with the reason", async () => {
    const name = await shSession("visual-bad");
    const refused = async (body: object) => {
      const r = await show(body);
      return [r.status, (await r.json()).error];
    };
    expect(await refused({ session: name, path: join(homeDir, "nope.html"), title: "T" })).toEqual([404, `no such file: ${join(homeDir, "nope.html")}`]);
    expect(await refused({ session: `${tag}-none`, path: "x.html", title: "T" })).toEqual([404, `no session named ${tag}-none`]);
    expect((await refused({ session: name, path: 3, title: "T" }))[0]).toBe(400);
    expect(await refused({ session: name, path: "/etc/hostname", title: "T" })).toEqual([403, "outside your home folder"]);
    expect(await refused({ session: name, path: join(tmp, "token"), title: "T" })).toEqual([403, "outside your home folder"]);
  });

  test("the page and the kit, read with the visual key in the path, with the headers that lock the page down", async () => {
    const name = await shSession("visual-read");
    writeFileSync(join(homeDir, "read.html"), page());
    const { id } = await (await show({ session: name, path: join(homeDir, "read.html"), title: "Read me" })).json();
    const key = visualKey(token);

    // The page: at <id>/, which both apps load, and at <id>, which an app from before visuals could be folders does.
    const csp = (host: string) => {
      const both = (path: string) => `http://${host}/visuals/${key}/${path} https://${host}/visuals/${key}/${path}`;
      return `default-src 'none'; script-src 'unsafe-inline' ${both(`${id}/`)} ${both("kit/")}; style-src 'self' 'unsafe-inline'; img-src data: blob: ${both(`${id}/`)}; font-src data:; connect-src ${both(`${id}/`)} blob:; frame-src 'none'; object-src 'none'; form-action 'none'; base-uri 'none'; sandbox allow-scripts`;
    };
    for (const path of [`/visuals/${key}/${id}/`, `/visuals/${key}/${id}`]) {
      const r = await raw(path);
      expect(r.status).toBe(200);
      expect(await r.text()).toBe(page());
      expect(r.headers.get("content-type")).toBe("text/html; charset=utf-8");
      expect(r.headers.get("content-security-policy")).toBe(csp("blimpd"));
      expect(r.headers.get("x-content-type-options")).toBe("nosniff");
      expect(r.headers.get("referrer-policy")).toBe("no-referrer");
      expect(r.headers.get("cache-control")).toBe("private, max-age=2592000, immutable");
      expect(r.headers.get("access-control-allow-origin")).toBeNull();
    }
    // The folder is named at the host the app asked, with its port.
    expect((await raw(`/visuals/${key}/${id}/`, { headers: { Host: "100.64.0.7:4873" } })).headers.get("content-security-policy")).toBe(csp("100.64.0.7:4873"));
    expect((await raw(`/visuals/${key}/${id}/`, { headers: { Host: "[fd7a::1]:4873" } })).headers.get("content-security-policy")).toBe(csp("[fd7a::1]:4873"));

    const kit = await raw(`/visuals/${key}/kit/chart.js`, { headers: { "Accept-Encoding": "gzip" } });
    expect(kit.status).toBe(200);
    expect(kit.headers.get("content-type")).toBe("text/javascript; charset=utf-8");
    expect(kit.headers.get("content-encoding")).toBe("gzip");
    expect((await kit.arrayBuffer()).byteLength).toBe(208_522); // fetch unzips it
    expect(kit.headers.get("cache-control")).toBe("private, max-age=3600");
    // The page's origin is null, so its modules are cross-origin: the kit says anyone with its address may read it.
    expect(kit.headers.get("access-control-allow-origin")).toBe("*");
    const three = await raw(`/visuals/${key}/kit/three/three.module.js`);
    expect(three.headers.get("content-type")).toBe("text/javascript; charset=utf-8");
    expect(three.headers.get("access-control-allow-origin")).toBe("*");
    expect((await three.arrayBuffer()).byteLength).toBe(658_900);
    expect((await raw(`/visuals/${key}/kit/three/addons/loaders/GLTFLoader.js`)).status).toBe(200);
    // Asked for under the page's folder, where its kit/ paths land: sent on to the one kit.
    const sent = await raw(`/visuals/${key}/${id}/kit/three/three.module.js`, { redirect: "manual" });
    expect(sent.status).toBe(307);
    expect(sent.headers.get("location")).toBe(`/visuals/${key}/kit/three/three.module.js`);
    expect(sent.headers.get("access-control-allow-origin")).toBe("*");
    const plain = await raw(`/visuals/${key}/kit/blimp.css`, { headers: { "Accept-Encoding": "identity" } });
    expect(plain.headers.get("content-encoding")).toBeNull();
    expect(await plain.text()).toContain("prefers-color-scheme: dark");

    // The phone's key reads the same; a wrong key, a missing copy or anything else don't.
    writeFileSync(phoneFile, phone);
    try {
      expect((await raw(`/visuals/${visualKey(phone)}/${id}`)).status).toBe(200);
    } finally {
      rmSync(phoneFile, { force: true });
    }
    expect((await raw(`/visuals/${visualKey(phone)}/${id}`)).status).toBe(401); // the phone was unpaired
    expect((await raw(`/visuals/${"0".repeat(64)}/${id}`)).status).toBe(401);
    expect((await raw(`/visuals/${key}/000000000000`)).status).toBe(404);
    expect((await raw(`/visuals/${key}/kit/store.ts`)).status).toBe(404);
    // fetch would resolve a plain ../ before sending it; an encoded one reaches blimpd.
    expect((await raw(`/visuals/${key}/kit/..%2F..%2Ftoken`)).status).toBe(404);
    expect((await raw(`/visuals/${key}/${id}`, { method: "POST" })).status).toBe(401);
    // The key is no token: it reads nothing else.
    for (const p of ["/sessions", "/visuals/key", "/health", `/fs/file?path=${encodeURIComponent(join(homeDir, "read.html"))}`])
      expect((await api(p, { headers: { Authorization: `Bearer ${key}` } }, false)).status).toBe(401);
  });
  test("a folder's files, read beside its page with the same headers, and nothing outside the copy", async () => {
    const name = await shSession("visual-folder");
    const dir = join(homeDir, "render");
    mkdirSync(join(dir, "models"), { recursive: true });
    writeFileSync(join(dir, "index.html"), page());
    const glb = Buffer.from([0x67, 0x6c, 0x54, 0x46, 0x02, 0x00, 0xff, 0x80]);
    writeFileSync(join(dir, "models", "couch one.glb"), glb);
    writeFileSync(join(dir, "wall.JPG"), "jpg");
    writeFileSync(join(dir, "scene.js"), "export const a = 1;");
    writeFileSync(join(dir, "data.xyz"), "?");
    writeFileSync(join(dir, "other.html"), "<p>other</p>");
    const { id } = await (await show({ session: name, path: dir, title: "The flat" })).json();
    const other = (await (await show({ session: name, path: dir, title: "Another" })).json()).id;
    const key = visualKey(token);
    const policy = (await raw(`/visuals/${key}/${id}/`)).headers.get("content-security-policy")!;
    expect(policy).toContain(`connect-src http://blimpd/visuals/${key}/${id}/ https://blimpd/visuals/${key}/${id}/ blob:;`);

    const r = await raw(`/visuals/${key}/${id}/models/couch%20one.glb`);
    expect(r.status).toBe(200);
    expect(Buffer.from(await r.arrayBuffer())).toEqual(glb);
    expect(r.headers.get("content-type")).toBe("model/gltf-binary");
    expect(r.headers.get("access-control-allow-origin")).toBe("*");
    expect(r.headers.get("content-security-policy")).toBe(policy);
    expect(r.headers.get("x-content-type-options")).toBe("nosniff");
    expect(r.headers.get("cache-control")).toBe("private, max-age=2592000, immutable");
    const type = async (path: string) => (await raw(`/visuals/${key}/${id}/${path}`)).headers.get("content-type");
    expect(await type("wall.JPG")).toBe("image/jpeg");
    expect(await type("scene.js")).toBe("text/javascript; charset=utf-8");
    expect(await type("data.xyz")).toBe("application/octet-stream");
    // An HTML file beside the page gets no more than the page does.
    const html = await raw(`/visuals/${key}/${id}/other.html`);
    expect(html.headers.get("content-type")).toBe("text/html; charset=utf-8");
    expect(html.headers.get("content-security-policy")).toBe(policy);

    // fetch would resolve a plain ../ before sending it; an encoded one reaches blimpd.
    for (const bad of ["nope.glb", "models", "models/", `..%2F${other}%2Findex.html`, `..%2F${id}.json`, "..%2F..%2Ftoken", "%2Fetc%2Fhostname", "models%2F..%2F..%2F..%2Ftoken", "%E0%A4%A", "a%00.glb"])
      expect((await raw(`/visuals/${key}/${id}/${bad}`)).status).toBe(404);
    expect((await raw(`/visuals/${key}/${id}x`)).status).toBe(404);
    expect((await raw(`/visuals/${key}/${id}/models/couch%20one.glb`, { method: "POST" })).status).toBe(401);
    expect((await raw(`/visuals/${"0".repeat(64)}/${id}/wall.JPG`)).status).toBe(401);
  });

  test("POST /visuals refuses a folder it can't show, with the reason", async () => {
    const name = await shSession("visual-folder-bad");
    const dir = join(homeDir, "no-page");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "a.glb"), "x");
    const r = await show({ session: name, path: dir, title: "T" });
    expect([r.status, (await r.json()).error]).toEqual([400, `no index.html in ${dir}: a folder's page is its index.html`]);
  });
});

describe("uploads", () => {
  const saved: string[] = [];
  afterAll(() => {
    for (const p of saved) if (basename(p).startsWith(tag)) rmSync(p, { force: true });
  });
  const up = async (name: string | null, body: BodyInit | null, headers: Record<string, string> = {}, auth = true) => {
    const r = await api(`/uploads${name === null ? "" : `?name=${encodeURIComponent(name)}`}`, { method: "POST", body, headers }, auth);
    const j = (await r.json()) as any;
    if (j.path) saved.push(j.path);
    return [r.status, j] as const;
  };

  test("POST /uploads saves a file in ~/.blimp/uploads under a plain name no file there has, for the Mac's token and the phone's", async () => {
    const dir = join(realpathSync(homedir()), ".blimp", "uploads");
    const photo = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x80]);
    const [status, first] = await up(`${tag} photo (1).jpg`, photo);
    expect(status).toBe(201);
    expect(first).toEqual({ path: join(dir, `${tag}-photo-1-.jpg`), size: 6 });
    expect(readFileSync(first.path)).toEqual(photo);
    // The same name again: beside the first, never over it.
    const [, second] = await up(`${tag} photo (1).jpg`, "other");
    expect(second.path).toBe(join(dir, `${tag}-photo-1--2.jpg`));
    const [, third] = await up(`${tag} photo (1).jpg`, "third");
    expect(third.path).toBe(join(dir, `${tag}-photo-1--3.jpg`));
    expect(readFileSync(first.path)).toEqual(photo);
    // A name can't leave the folder.
    const [, away] = await up(`../../${tag}-away.png`, "x");
    expect(away.path).toBe(join(dir, `${tag}-away.png`));

    const phoneFile = join(tmp, "phone-token");
    const phone = "cafe".repeat(16);
    writeFileSync(phoneFile, phone);
    try {
      const [s2, fromPhone] = await up(`${tag}-phone.mp4`, "video", { Authorization: `Bearer ${phone}` }, false);
      expect(s2).toBe(201);
      expect(fromPhone.path).toBe(join(dir, `${tag}-phone.mp4`));
      // What the phone's chat loads a picture with: the file, by its path.
      const read = await api(`/fs/file?path=${encodeURIComponent(first.path)}`, { headers: { Authorization: `Bearer ${phone}` } }, false);
      expect(read.status).toBe(200);
      expect(read.headers.get("content-type")).toBe("image/jpeg");
      expect(Buffer.from(await read.arrayBuffer())).toEqual(photo);
    } finally {
      rmSync(phoneFile, { force: true });
    }
  });

  test("POST /uploads refuses a request with no name, no file or no token", async () => {
    expect(await up(null, "x")).toEqual([400, { error: "name is required" }]);
    expect(await up("", "x")).toEqual([400, { error: "name is required" }]);
    expect((await up(`${tag}-none.png`, "x", {}, false))[0]).toBe(401);
    expect((await api(`/uploads?name=${tag}-get.png`)).status).toBe(404);
    expect(existsSync(join(realpathSync(homedir()), ".blimp", "uploads", `${tag}-none.png`))).toBe(false);
  });
});

describe("feed", () => {
  const config = join(tmp, "config.json");
  const feedFile = join(tmp, "feed.json");
  const a = "a".repeat(16);
  const b = "b".repeat(16);
  const card = (id: string, at: number) => ({ id, url: `https://example.com/${id}`, title: `Card ${id}`, sources: [{ kind: "hn", name: "Hacker News", score: 10 }], at, rank: 1, summary: "What it is.", tries: 0 });
  // Cards a and b, ready; lastRun now, so the job doesn't fetch while the tests run. Then the switch.
  const setUp = (on: boolean) => {
    const now = Date.now();
    writeFileSync(feedFile, JSON.stringify({ cards: { [a]: card(a, now), [b]: card(b, now - 1000) }, seen: {}, saved: [], runs: { "Hacker News": { at: now, ok: true } }, lastRun: now, calls: [] }));
    writeFileSync(config, JSON.stringify(on ? { names: false, feed: { on: true } } : { names: false }));
  };
  const post = (path: string, body: unknown) => api(path, { method: "POST", body: JSON.stringify(body) });
  afterAll(() => {
    writeFileSync(config, JSON.stringify({ names: false }));
    rmSync(feedFile, { force: true });
  });

  test("GET /feed while it's off: nothing", async () => {
    setUp(false);
    expect(await (await api("/feed")).json()).toEqual({ on: false, cards: [], saved: [], runs: {}, next: 0 });
  });

  test("on: the unseen cards in order; a seen one doesn't come back; a saved one is listed until it's unsaved", async () => {
    setUp(true);
    let f = await (await api("/feed")).json();
    expect(f.on).toBe(true);
    expect(f.cards.map((c: any) => c.id)).toEqual([a, b]);
    expect(f.cards[0].tries).toBeUndefined();
    expect(f.runs["Hacker News"].ok).toBe(true);
    expect((await post("/feed/seen", { ids: [a] })).status).toBe(204);
    expect((await post("/feed/saved", { id: b, saved: true })).status).toBe(204);
    f = await (await api("/feed")).json();
    expect(f.cards.map((c: any) => c.id)).toEqual([b]);
    expect(f.saved.map((c: any) => c.id)).toEqual([b]);
    expect((await post("/feed/saved", { id: b, saved: false })).status).toBe(204);
    expect((await (await api("/feed")).json()).saved).toEqual([]);
  });

  test("bad ids are 400; an unknown card is 404", async () => {
    setUp(true);
    expect((await post("/feed/seen", { ids: ["nope"] })).status).toBe(400);
    expect((await post("/feed/seen", { ids: "x" })).status).toBe(400);
    expect((await post("/feed/seen", { ids: Array(501).fill(a) })).status).toBe(400);
    expect((await post("/feed/saved", { id: a, saved: "yes" })).status).toBe(400);
    expect((await post("/feed/saved", { id: "c".repeat(16), saved: true })).status).toBe(404);
  });

  test("the events socket says whether it's on and how many are unseen, as it opens and when that changes", async () => {
    setUp(true);
    // blimpd publishes only a change from the last message it sent, and setUp rewrote the file behind its back: tell it (nothing marked) so the drop to 1 below is a change.
    await post("/feed/seen", { ids: [] });
    const s = await socket("/events");
    try {
      await until(() => s.messages.find((m) => m.type === "feed"), "the feed message");
      expect(s.messages.find((m) => m.type === "feed")).toEqual({ type: "feed", on: true, unseen: 2 });
      await post("/feed/seen", { ids: [a] });
      await until(() => s.messages.some((m) => m.type === "feed" && m.unseen === 1), "the count to drop to 1");
    } finally {
      s.ws.close();
    }
  });

  test("the widget key can't read the feed", async () => {
    const phoneFile = join(tmp, "phone-token");
    const phone = "beef".repeat(16);
    writeFileSync(phoneFile, phone);
    try {
      const r = await api("/feed", { headers: { Authorization: `Bearer ${widgetKey(phone)}` } }, false);
      expect(r.status).toBe(401);
    } finally {
      rmSync(phoneFile, { force: true });
    }
  });
});

// Texting (src/messages/): a blimpd with texting and the assistant on, a stand-in for the assistant's Claude that
// echoes what it's typed, and HTTP calls in place of the relay.
describe("texting the assistant", () => {
  const mDir = mkdtempSync(join(tmpdir(), "blimp-msg-"));
  const mSock = join(mDir, "blimpd.sock");
  const mClaude = join(mDir, "claude");
  const sid = "c1c1c1c1-c1c1-4c1c-8c1c-c1c1c1c1c1c1";
  const transcript = join(mClaude, "projects", "p", `${sid}.jsonl`);
  const ECHO = `while IFS= read -r l; do printf 'got:%s\\n' "$(printf %s "$l" | tr '\\033' '~')"; done`;
  const line = (o: object) => JSON.stringify({ timestamp: new Date().toISOString(), ...o }) + "\n";
  const said = (uuid: string, text: string) => line({ type: "assistant", uuid, message: { role: "assistant", content: [{ type: "text", text }] } });
  let mServer: ReturnType<typeof Bun.spawn>;
  let mToken = "";
  let relayKey = "";
  const call = (path: string, key: string, init: RequestInit = {}) =>
    fetch(`http://blimpd${path}`, { ...init, unix: mSock, headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json", ...(init.headers as any) } } as any);
  const textIn = (id: string, text: string) => call("/messages/in", relayKey, { method: "POST", body: JSON.stringify({ id, from: "+15550000000", text }) });
  const out = async (wait = 0) => ((await (await call(`/messages/out?wait=${wait}`, relayKey)).json()) as { texts: { id: string; text: string }[] }).texts;
  const sent = (id: string) => call(`/messages/out/${encodeURIComponent(id)}/sent`, relayKey, { method: "POST" });
  const status = (s: object) => {
    mkdirSync(join(mDir, "status"), { recursive: true });
    writeFileSync(join(mDir, "status", "assistant.json"), JSON.stringify({ sessionId: sid, ...s }));
  };
  // What the assistant's screen shows, from an attach socket.
  async function view() {
    const v = { text: "", ws: new WebSocket(`ws+unix://${mSock}:/sessions/assistant/attach?cols=200&rows=40&token=${mToken}`) };
    v.ws.binaryType = "arraybuffer";
    v.ws.onmessage = (e) => (v.text += typeof e.data === "string" ? "" : new TextDecoder().decode(e.data));
    await new Promise((res, rej) => ((v.ws.onopen = res), (v.ws.onerror = () => rej(new Error("attach failed")))));
    return v;
  }

  beforeAll(async () => {
    mkdirSync(mDir, { recursive: true, mode: 0o700 });
    for (const d of [join(mClaude, "sessions"), join(mClaude, "projects", "p")]) mkdirSync(d, { recursive: true });
    writeFileSync(transcript, line({ type: "user", uuid: "u0", message: { role: "user", content: "hello" } }));
    // The assistant's session, there before blimpd starts, so the keep-alive leaves it be.
    Bun.spawnSync([zmxPath(), "attach", "assistant", "sh", "-c", ECHO], { env, cwd: mDir, stdin: "ignore", stdout: "ignore", stderr: "ignore" });
    await until(() => zmxNames().includes("assistant"), "the assistant's session");
    const pid = parseZmxList(zmx("list").stdout.toString()).find((s) => s.name === "assistant")!.pid;
    writeFileSync(join(mClaude, "sessions", `${pid}.json`), JSON.stringify({ sessionId: sid, cwd: mDir, status: "idle" }));
    writeFileSync(join(mDir, "config.json"), JSON.stringify({ names: false, assistant: true, messages: { on: true } }));
    const on = Bun.spawnSync(["bun", mainTs, "messages", "on"], { env: { ...env, BLIMPD_SOCKET: mSock } });
    expect(on.exitCode).toBe(0);
    relayKey = readFileSync(join(mDir, "relay-key"), "utf8").trim();
    mServer = Bun.spawn(["bun", mainTs, "serve"], { env: { ...env, BLIMPD_SOCKET: mSock, CLAUDE_CONFIG_DIR: mClaude }, stdout: "ignore", stderr: "inherit" });
    await until(() => {
      try {
        return statSync(mSock).isSocket() && (mToken = readFileSync(join(mDir, "token"), "utf8").trim());
      } catch {
        return false;
      }
    }, "the texting blimpd");
    // Texting has started once it has noted the assistant's reply at that moment.
    await until(() => {
      try {
        return JSON.parse(readFileSync(join(mDir, "messages.json"), "utf8")).primed === true;
      } catch {
        return false;
      }
    }, "texting to start", 10000);
  }, 30000);

  // blimpd gone before its assistant: with the assistant on, it would start a real claude in its place.
  afterAll(async () => {
    mServer?.kill();
    await mServer?.exited;
    zmx("kill", "assistant", "--force");
    rmSync(mDir, { recursive: true, force: true });
  });

  test("the relay's key reaches only /messages/, and no other key reaches those", async () => {
    expect((await call("/sessions", relayKey)).status).toBe(401);
    expect((await call("/messages/out?wait=0", mToken)).status).toBe(401);
    expect((await call("/messages/out?wait=0", "0".repeat(64))).status).toBe(401);
    expect((await call("/messages/out?wait=0", relayKey)).status).toBe(200);
    expect((await call("/messages/in", relayKey, { method: "POST", body: "{}" })).status).toBe(400);
  });

  // Past Bun's default idle timeout (10 s, cut at about 12), as the relay's 25 s wait needs.
  test("a long wait with nothing to send answers once it's over, its request held open", async () => {
    const start = Date.now();
    const r = await call("/messages/out?wait=15", relayKey);
    expect([r.status, await r.json()]).toEqual([200, { texts: [] }]);
    expect(Date.now() - start).toBeGreaterThanOrEqual(14_500);
  }, 40000);

  test("a text in is typed into the assistant, once", async () => {
    const v = await view();
    const r = await textIn("g1", "hello from the phone");
    expect([r.status, await r.json()]).toEqual([200, { ok: true }]);
    expect(await (await textIn("g1", "hello from the phone")).json()).toEqual({ ok: true, dup: true });
    await until(() => v.text.includes("hello from the phone"), "the text typed into the assistant", 10000);
    v.ws.close();
  }, 20000);

  test("a finished turn's reply goes out as plain text and stays until the relay says it's sent", async () => {
    status({ state: "working", at: Date.now() });
    appendFileSync(transcript, said("a1", "**Done.** See [the PR](https://e.com/1)."));
    status({ state: "done", at: Date.now(), event: "Stop" });
    const texts = await until(async () => {
      const t = await out(2);
      return t.length ? t : undefined;
    }, "the reply texted", 10000);
    expect(texts.map((t) => t.text)).toEqual(["Done. See the PR (https://e.com/1)."]);
    expect((await out()).map((t) => t.id)).toEqual([texts[0].id]);
    expect(await (await sent(texts[0].id)).json()).toEqual({ ok: true });
    expect(await out()).toEqual([]);
  }, 20000);

  // Claude Code writes a queued prompt about 0.25 s after the turn it waited for ends: sooner than a tick sees done.
  // A prompt in the middle of a turn doesn't make the text before it a reply.
  test("a reply a prompt came right after is texted too, before the next one; text in between isn't", async () => {
    status({ state: "working", at: Date.now() });
    const prompt = (uuid: string, text: string) => line({ type: "user", uuid, message: { role: "user", content: text } });
    appendFileSync(
      transcript,
      said("a2", "first") +
        prompt("u2", "and then?") +
        line({ type: "assistant", uuid: "a2b", message: { role: "assistant", content: [{ type: "text", text: "looking" }, { type: "tool_use", id: "tu1", name: "Bash", input: { command: "ls" } }] } }) +
        line({ type: "user", uuid: "u2b", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "tu1", content: "x" }] } }) +
        prompt("u2c", "also this") +
        said("a3", "second"),
    );
    status({ state: "done", at: Date.now(), event: "Stop" });
    const texts = await until(async () => {
      const t = await out(2);
      return t.some((x) => x.text === "second") ? t : undefined;
    }, "the second reply texted", 10000);
    expect(texts.map((t) => t.text)).toEqual(["first", "second"]);
    for (const t of texts) await sent(t.id);
  }, 20000);

  test("a permission question is texted, and a texted yes answers it", async () => {
    const v = await view();
    const prompt = promptFromHook({ hook_event_name: "PermissionRequest", tool_name: "Bash", tool_input: { command: "blimpd send x hi" }, cwd: mDir });
    // Texted once it has asked for 3 s. Not backdated: a status file older than the session (a few seconds old
    // here) is taken for an earlier session's, and ignored.
    status({ state: "waiting", at: Date.now(), event: "PermissionRequest", prompt });
    const [asked] = await until(async () => {
      const t = (await out(2)).filter((x) => x.text.endsWith("Reply yes or no."));
      return t.length ? t : undefined;
    }, "the question texted", 10000);
    expect(asked.text.startsWith("OK to run this?\n")).toBe(true);
    expect(asked.text).toContain("blimpd send x hi");
    await sent(asked.id);
    expect((await textIn("g2", "yes")).status).toBe(200);
    await until(() => (v.ws.send(new TextEncoder().encode("\r")), v.text.includes("got:1")), "the Yes typed into the assistant", 10000);
    v.ws.close();
  }, 20000);

  test("texting off: every /messages/ route answers 403", async () => {
    expect(Bun.spawnSync(["bun", mainTs, "messages", "off"], { env: { ...env, BLIMPD_SOCKET: mSock } }).exitCode).toBe(0);
    for (const r of [await call("/messages/out?wait=0", relayKey), await textIn("g3", "hi"), await sent("x")])
      expect([r.status, await r.json()]).toEqual([403, { error: "messages is off" }]);
  });
});

describe("markers", () => {
  const markersFile = join(tmp, "markers.json");
  const putMarker = (key: string, body: unknown) =>
    api(`/markers/${key}`, { method: "PUT", body: JSON.stringify(body) });

  test("PUT and DELETE /markers/:key validate key and body, persist atomically at mode 0600, and trigger events tick", async () => {
    const uuid = "0505a17a-ca61-499f-92c7-2b0bbef7682e";
    const nameKey = "name:blimp-123456";

    // Unauthorized
    expect((await api(`/markers/${uuid}`, { method: "PUT", body: JSON.stringify({ kind: "color", value: "red" }) }, false)).status).toBe(401);
    expect((await api(`/markers/${uuid}`, { method: "DELETE" }, false)).status).toBe(401);

    // Bad keys
    for (const badKey of ["random-string", "..%2Fetc", "name%3A..%2Fbad", "name%3A"]) {
      expect((await putMarker(badKey, { kind: "color", value: "red" })).status).toBe(400);
      expect((await api(`/markers/${badKey}`, { method: "DELETE" })).status).toBe(400);
    }

    // Bad bodies
    expect((await api(`/markers/${uuid}`, { method: "PUT", body: "not json" })).status).toBe(400);
    for (const badBody of [null, [], {}, { kind: "color", value: "pink" }, { kind: "icon", value: "skull" }, { kind: "color", value: "star" }, { kind: "icon", value: "red" }, { kind: "other", value: "red" }]) {
      expect((await putMarker(uuid, badBody)).status).toBe(400);
    }
    expect(existsSync(markersFile)).toBe(false);

    // Connect an events listener to exercise publishSessionsNow(server) on PUT/DELETE
    const e = await socket("/events");
    await until(() => e.messages.some((m) => m.type === "sessions"), "initial sessions on events");

    try {
      const r1 = await putMarker(uuid, { kind: "color", value: "blue" });
      expect(r1.status).toBe(204);
      expect(await r1.text()).toBe("");
      expect(statSync(markersFile).mode & 0o777).toBe(0o600);
      expect(existsSync(`${markersFile}.tmp`)).toBe(false);

      const r2 = await putMarker(nameKey, { kind: "icon", value: "rocket" });
      expect(r2.status).toBe(204);

      const stored = JSON.parse(readFileSync(markersFile, "utf8"));
      expect(stored[uuid]).toMatchObject({ kind: "color", value: "blue" });
      expect(typeof stored[uuid].at).toBe("number");
      expect(stored[nameKey]).toMatchObject({ kind: "icon", value: "rocket" });
      expect(typeof stored[nameKey].at).toBe("number");

      // Update existing key
      expect((await putMarker(nameKey, { kind: "color", value: "green" })).status).toBe(204);
      expect(JSON.parse(readFileSync(markersFile, "utf8"))[nameKey]).toMatchObject({ kind: "color", value: "green" });

      // Delete one, then the other, then deleting absent valid key still returns 204
      expect((await api(`/markers/${nameKey}`, { method: "DELETE" })).status).toBe(204);
      const afterDel = JSON.parse(readFileSync(markersFile, "utf8"));
      expect(afterDel[nameKey]).toBeUndefined();
      expect(afterDel[uuid]).toMatchObject({ kind: "color", value: "blue" });

      expect((await api(`/markers/${uuid}`, { method: "DELETE" })).status).toBe(204);
      expect(JSON.parse(readFileSync(markersFile, "utf8"))).toEqual({});
      expect((await api(`/markers/${uuid}`, { method: "DELETE" })).status).toBe(204);
    } finally {
      e.ws.close();
    }
  });
});

describe("antigravity", () => {
  const aTmp = mkdtempSync(join(tmpdir(), "blimp-agy-srv-"));
  const aHome = realpathSync(mkdtempSync(join(homedir(), ".blimptest-agy-")));
  const aSock = join(aTmp, "blimpd.sock");
  const aAgyDir = join(aTmp, "antigravity");
  const aClaudeDir = join(aTmp, "claude");
  const aBin = join(aTmp, "bin");
  mkdirSync(aBin, { recursive: true });
  writeFileSync(join(aBin, "agy"), "#!/bin/sh\necho \"fake-agy args:[$*]\"\nexec cat\n");
  chmodSync(join(aBin, "agy"), 0o755);

  let aServer: ReturnType<typeof Bun.spawn>;
  let aToken = "";
  const aApi = (path: string, init: RequestInit = {}) =>
    fetch(`http://blimpd${path}`, { ...init, unix: aSock, headers: { Authorization: `Bearer ${aToken}`, ...(init.headers as any) } } as any);
  const projDir = join(aHome, `${tag}-proj`);
  mkdirSync(projDir, { recursive: true });

  const agyConv1 = "aaaa1111-1111-1111-1111-111111111111";
  const agyConv2 = "bbbb2222-2222-2222-2222-222222222222";
  const claudeConv = "cccc3333-3333-3333-3333-333333333333";

  beforeAll(async () => {
    mkdirSync(aAgyDir, { recursive: true });
    const db = new Database(join(aAgyDir, "conversation_summaries.db"));
    db.exec(`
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
    db.prepare(
      `INSERT INTO conversation_summaries (conversation_id, title, workspace_uris, status, last_modified_time) VALUES (?, ?, ?, ?, ?)`,
    ).run(agyConv1, "Neon task", JSON.stringify([`file://${projDir}`]), "CASCADE_RUN_STATUS_IDLE", "2026-12-09 21:00:00.000+00:00");
    db.prepare(
      `INSERT INTO conversation_summaries (conversation_id, title, workspace_uris, status, last_modified_time) VALUES (?, ?, ?, ?, ?)`,
    ).run(agyConv2, "Plain agy task", JSON.stringify([`file://${projDir}`]), "CASCADE_RUN_STATUS_RUNNING", "2026-12-09 20:00:00.000+00:00");
    db.close();

    const logs1 = join(aAgyDir, "brain", agyConv1, ".system_generated", "logs");
    mkdirSync(logs1, { recursive: true });
    writeFileSync(join(logs1, "transcript.jsonl"), JSON.stringify({ type: "PLANNER_RESPONSE", model: "gemini-4-neon-high" }) + "\n");

    const cFolder = join(aClaudeDir, "projects", projectFolderName(projDir));
    mkdirSync(cFolder, { recursive: true });
    writeFileSync(
      join(cFolder, `${claudeConv}.jsonl`),
      JSON.stringify({ type: "user", cwd: projDir, message: { content: "Claude task" } }) +
        "\n" +
        JSON.stringify({ type: "assistant", message: { role: "assistant", model: "claude-opus-5-5", content: [{ type: "text", text: "hi" }] } }) +
        "\n",
    );

    writeFileSync(join(aTmp, "config.json"), JSON.stringify({ names: false }));
    const aPath = `${aBin}:${fakeBin}:${pathWithout(env.PATH, aTmp, "agy")}`;
    aServer = Bun.spawn([process.execPath, join(import.meta.dir, "..", "src", "main.ts"), "serve"], {
      env: {
        ...env,
        HOME: aHome,
        BLIMPD_SOCKET: aSock,
        CLAUDE_CONFIG_DIR: aClaudeDir,
        ANTIGRAVITY_APP_DATA_DIR: aAgyDir,
        SHELL: fakeShell,
        PATH: aPath,
      },
      stdout: "pipe",
      stderr: "inherit",
    });
    await until(() => {
      try {
        return statSync(aSock).isSocket() && (aToken = readFileSync(join(aTmp, "token"), "utf8").trim());
      } catch {
        return false;
      }
    }, "antigravity blimpd to start");
  });

  afterAll(() => {
    aServer?.kill();
    rmSync(aTmp, { recursive: true, force: true });
    rmSync(aHome, { recursive: true, force: true });
  });

  async function attachAndRead(name: string, waitFor: string) {
    const s = await new Promise<{ ws: WebSocket; text: string }>((res, rej) => {
      const ws = new WebSocket(`ws+unix://${aSock}:/sessions/${name}/attach?token=${aToken}`);
      ws.binaryType = "arraybuffer";
      const x = { ws, text: "" };
      ws.onmessage = (e) => (x.text += typeof e.data === "string" ? "" : new TextDecoder().decode(e.data));
      ws.onopen = () => res(x);
      ws.onerror = () => rej(new Error("attach failed"));
    });
    await until(() => s.text.replace(/\r\n/g, "").includes(waitFor), `output ${waitFor}`);
    s.ws.close();
    return s.text.replace(/\r\n/g, "");
  }

  test("GET /kinds includes antigravity right after codex when agy is installed", async () => {
    const list = (await (await aApi("/kinds")).json()) as { id: string; label: string; available: boolean }[];
    expect(list.map((k) => k.id)).toEqual(["claude", "claude-glm", "codex", "antigravity", "shell"]);
    expect(list.find((k) => k.id === "antigravity")).toEqual({ id: "antigravity", label: "Antigravity", available: true });
  });

  test("POST /sessions supports built-in antigravity, auto-detected resume, custom gemini-neon resume, session-conversations.json, markers, conversations, and recent folders", async () => {
    const post = (body: object) => aApi("/sessions", { method: "POST", body: JSON.stringify(body) });

    // Validation for antigravity options & disallowed resume kinds
    expect((await post({ dir: projDir, kind: "shell", prompt: "hi" })).status).toBe(400);
    expect((await post({ dir: projDir, kind: "antigravity", effort: "ultra" })).status).toBe(400);
    expect((await post({ dir: projDir, kind: "antigravity", resume: agyConv2, model: "gemini-4-neon-high" })).status).toBe(400);
    expect((await post({ dir: projDir, kind: "codex-login", resume: agyConv2 })).status).toBe(400);
    expect((await post({ dir: projDir, kind: "shell", resume: agyConv2 })).status).toBe(400);

    // Built-in antigravity with --model, --effort, and --prompt-interactive
    const rPrompt = await post({ dir: projDir, name: "agy-prompt", kind: "antigravity", model: "gemini-4-neon", effort: "high", prompt: "hi" });
    expect(rPrompt.status).toBe(201);
    const { name: promptName } = await rPrompt.json();
    made.push(promptName);
    expect(await attachAndRead(promptName, "fake-agy args:[--model gemini-4-neon --effort high --prompt-interactive=hi]")).toContain(
      "fake-agy args:[--model gemini-4-neon --effort high --prompt-interactive=hi]",
    );

    // Built-in antigravity with --model
    const rNew = await post({ dir: projDir, name: "agy-new", kind: "antigravity", model: "gemini-4-neon-high" });
    expect(rNew.status).toBe(201);
    const { name: newName } = await rNew.json();
    made.push(newName);
    expect(await attachAndRead(newName, "fake-agy args:[--model gemini-4-neon-high]")).toContain("fake-agy args:[--model gemini-4-neon-high]");

    // Marker placed by name:<zmx> on new session before it has a sessionId
    expect((await aApi(`/markers/name:${newName}`, { method: "PUT", body: JSON.stringify({ kind: "color", value: "orange" }) })).status).toBe(204);

    // Auto-detected Antigravity resume without kind (no custom kind yet -> built-in antigravity)
    const rResume = await post({ dir: projDir, name: "agy-res", resume: agyConv2 });
    expect(rResume.status).toBe(201);
    const { name: resName } = await rResume.json();
    made.push(resName);
    expect(await attachAndRead(resName, `fake-agy args:[--resume ${agyConv2}]`)).toContain(`fake-agy args:[--resume ${agyConv2}]`);

    const memo = JSON.parse(readFileSync(join(aTmp, "session-conversations.json"), "utf8"));
    expect(memo[resName]).toBe(agyConv2);

    // Custom gemini-neon in kinds.json matching agyConv1's model
    const fullAgy = join(aBin, "agy");
    writeFileSync(
      join(aTmp, "kinds.json"),
      JSON.stringify({
        kinds: [{ id: "gemini-neon", label: "Gemini Neon", command: [fullAgy, "--model", "gemini-4-neon-high"] }],
      }),
    );
    const rCustom = await post({ dir: projDir, name: "agy-neon", resume: agyConv1 });
    expect(rCustom.status).toBe(201);
    const { name: customName } = await rCustom.json();
    made.push(customName);
    expect(await attachAndRead(customName, `fake-agy args:[--model gemini-4-neon-high --resume ${agyConv1}]`)).toContain(
      `fake-agy args:[--model gemini-4-neon-high --resume ${agyConv1}]`,
    );

    // Marker on agyConv1 attaches to both running session and Earlier conversation
    expect((await aApi(`/markers/${agyConv1}`, { method: "PUT", body: JSON.stringify({ kind: "icon", value: "star" }) })).status).toBe(204);

    const sessions: any[] = await (await aApi("/sessions")).json();
    expect(sessions.find((s) => s.name === newName)).toMatchObject({
      kind: "antigravity",
      harness: "antigravity",
      pill: { harness: "antigravity", text: "AGY" },
      marker: { kind: "color", value: "orange" },
    });
    expect(sessions.find((s) => s.name === resName)).toMatchObject({
      kind: "antigravity",
      sessionId: agyConv2,
      title: "Plain agy task",
      harness: "antigravity",
      state: "working",
      pill: { harness: "antigravity", text: "AGY" },
    });
    expect(sessions.find((s) => s.name === customName)).toMatchObject({
      kind: "gemini-neon",
      sessionId: agyConv1,
      title: "Neon task",
      model: "gemini-4-neon-high",
      harness: "antigravity",
      state: "done",
      pill: { harness: "antigravity", text: "AGY · Neon" },
      marker: { kind: "icon", value: "star" },
    });

    // Unified GET /conversations merges Claude + Antigravity with pills and markers
    const convs: any[] = await (await aApi(`/conversations?dir=${encodeURIComponent(projDir)}`)).json();
    expect(convs.find((c) => c.sessionId === agyConv1)).toMatchObject({
      title: "Neon task",
      harness: "antigravity",
      model: "gemini-4-neon-high",
      pill: { harness: "antigravity", text: "AGY · Neon" },
      marker: { kind: "icon", value: "star" },
    });
    expect(convs.find((c) => c.sessionId === claudeConv)).toMatchObject({
      title: "Claude task",
      harness: "claude",
      model: "claude-opus-5-5",
      pill: { harness: "claude", text: "Claude · Opus" },
    });

    // GET /folders/recent includes Antigravity workspace folder
    const recent: any[] = await (await aApi("/folders/recent")).json();
    expect(recent.map((r) => r.dir)).toContain(projDir);

    // When a fresh hook gives agy-new a sessionId, its name:<zmx> marker promotes to that sessionId
    const promotedId = "dddd4444-4444-4444-4444-444444444444";
    mkdirSync(join(aTmp, "status"), { recursive: true });
    writeFileSync(join(aTmp, "status", `${newName}.json`), JSON.stringify({ state: "working", at: Date.now() + 5000, sessionId: promotedId }));
    const afterHook: any[] = await (await aApi("/sessions")).json();
    expect(afterHook.find((s) => s.name === newName)).toMatchObject({
      sessionId: promotedId,
      state: "working",
      marker: { kind: "color", value: "orange" },
    });
    const markersOnDisk = JSON.parse(readFileSync(join(aTmp, "markers.json"), "utf8"));
    expect(markersOnDisk[`name:${newName}`]).toBeUndefined();
    expect(markersOnDisk[promotedId]).toMatchObject({ kind: "color", value: "orange" });

    // Reusing the same custom session name without `resume` clears its prior session-conversations.json entry
    const rReuse1 = await post({ dir: projDir, name: "reused", resume: agyConv2 });
    expect(rReuse1.status).toBe(201);
    const { name: reusedName } = await rReuse1.json();
    expect(JSON.parse(readFileSync(join(aTmp, "session-conversations.json"), "utf8"))[reusedName]).toBe(agyConv2);
    expect((await aApi(`/sessions/${reusedName}`, { method: "DELETE" })).status).toBe(204);

    const rReuse2 = await post({ dir: projDir, name: "reused", kind: "antigravity" });
    expect(rReuse2.status).toBe(201);
    const { name: reusedName2 } = await rReuse2.json();
    expect(reusedName2).toBe(reusedName);
    made.push(reusedName2);
    const memoAfterReuse = JSON.parse(readFileSync(join(aTmp, "session-conversations.json"), "utf8"));
    expect(memoAfterReuse[reusedName2]).toBeUndefined();
    const sessionsAfterReuse: any[] = await (await aApi("/sessions")).json();
    const freshReused = sessionsAfterReuse.find((s) => s.name === reusedName2);
    expect(freshReused).toMatchObject({ kind: "antigravity", title: reusedName2, state: "unknown" });
    expect(freshReused.sessionId).toBeUndefined();

    // Custom kind with explicit kind: "claude" still rejects effort (only built-in "claude" forwards --effort in launchFor)
    const customClaudeCmd = join(aBin, "custom-claude");
    writeFileSync(customClaudeCmd, "#!/bin/sh\nexec cat\n");
    chmodSync(customClaudeCmd, 0o755);
    writeFileSync(
      join(aTmp, "kinds.json"),
      JSON.stringify({
        kinds: [
          { id: "gemini-neon", label: "Gemini Neon", command: [fullAgy, "--model", "gemini-4-neon-high"] },
          { id: "claude-custom", label: "Custom Claude", command: [customClaudeCmd], kind: "claude" },
        ],
      }),
    );
    expect((await post({ dir: projDir, kind: "claude-custom", effort: "high" })).status).toBe(400);
    expect((await post({ dir: projDir, kind: "claude-custom", model: "opus" })).status).toBe(400);
  }, 30000);
});

describe("channels", () => {
  const projectDir = join(homeDir, "channels-proj");
  const otherDir = join(homeDir, "channels-other");
  const fileInProject = join(projectDir, "README.md");
  const codexHome = join(tmp, "codex");
  const agyHome = join(tmp, "antigravity");

  const req = (method: string, path: string, body?: unknown, auth = true) =>
    api(
      path,
      {
        method,
        ...(body !== undefined ? { body: typeof body === "string" ? body : JSON.stringify(body), headers: { "Content-Type": "application/json" } } : {}),
      },
      auth,
    );

  test("HTTP CRUD, reorder, thread bindings/pins, guardrails, and live /events broadcasts", async () => {
    mkdirSync(projectDir, { recursive: true });
    mkdirSync(otherDir, { recursive: true });
    writeFileSync(fileInProject, "# proj\n");

    // 401 without token
    expect((await req("GET", "/channels", undefined, false)).status).toBe(401);
    expect((await req("POST", "/channels", { dir: projectDir, name: "bugs" }, false)).status).toBe(401);
    expect((await req("PATCH", "/channels/ch_00000000", { dir: projectDir, name: "bugs" }, false)).status).toBe(401);
    expect((await req("PUT", "/channels/order", { dir: projectDir, order: [] }, false)).status).toBe(401);
    expect((await req("DELETE", `/channels/ch_00000000?dir=${encodeURIComponent(projectDir)}`, undefined, false)).status).toBe(401);
    expect((await req("PUT", "/threads/channel", { dir: projectDir, key: "name:s1", channelId: "general" }, false)).status).toBe(401);
    expect((await req("PUT", "/threads/pin", { dir: projectDir, key: "name:s1", pinned: true }, false)).status).toBe(401);

    // 403 outside home
    expect((await req("GET", `/channels?dir=${encodeURIComponent(tmp)}`)).status).toBe(403);
    expect((await req("POST", "/channels", { dir: tmp, name: "bugs" })).status).toBe(403);
    expect((await req("PATCH", "/channels/ch_00000000", { dir: tmp, name: "bugs" })).status).toBe(403);
    expect((await req("PUT", "/channels/order", { dir: tmp, order: [] })).status).toBe(403);
    expect((await req("DELETE", `/channels/ch_00000000?dir=${encodeURIComponent(tmp)}`)).status).toBe(403);
    expect((await req("PUT", "/threads/channel", { dir: tmp, key: "name:s1", channelId: "general" })).status).toBe(403);
    expect((await req("PUT", "/threads/pin", { dir: tmp, key: "name:s1", pinned: true })).status).toBe(403);

    // 400 validation & 404 missing
    expect((await req("POST", "/channels", "not json")).status).toBe(400);
    expect((await req("POST", "/channels", "null")).status).toBe(400);
    expect((await req("POST", "/channels", "[]")).status).toBe(400);
    expect((await req("POST", "/channels", { name: "bugs" })).status).toBe(400);
    expect((await req("POST", "/channels", { dir: fileInProject, name: "bugs" })).status).toBe(400);
    expect((await req("POST", "/channels", { dir: projectDir, name: "general" })).status).toBe(400);
    expect((await req("POST", "/channels", { dir: projectDir, name: "   " })).status).toBe(400);
    expect((await req("POST", "/channels", { dir: projectDir, name: 123 })).status).toBe(400);
    expect((await req("PATCH", "/channels/general", { dir: projectDir, name: "main" })).status).toBe(400);
    expect((await req("PATCH", "/channels/ch_00000000", { dir: projectDir, name: "valid" })).status).toBe(404);
    expect((await req("PUT", "/channels/order", { dir: projectDir, order: [123] })).status).toBe(400);
    expect((await req("DELETE", `/channels/general?dir=${encodeURIComponent(projectDir)}`)).status).toBe(400);
    expect((await req("DELETE", "/channels/ch_00000000")).status).toBe(400);
    expect((await req("DELETE", `/channels/ch_00000000?dir=${encodeURIComponent(projectDir)}`)).status).toBe(404);
    expect((await req("PUT", "/threads/channel", { dir: projectDir, key: "bad-key", channelId: "general" })).status).toBe(400);
    expect((await req("PUT", "/threads/channel", { dir: projectDir, key: "name:s1", channelId: "ch_00000000" })).status).toBe(404);
    expect((await req("PUT", "/threads/pin", { dir: projectDir, key: "name:s1", pinned: "yes" })).status).toBe(400);
    expect((await req("PUT", "/threads/pin", { dir: projectDir, key: "name:s1", pinned: true, channelId: "ch_00000000" })).status).toBe(404);

    // Connect /events and verify initial channels message
    const ev = await socket("/events");
    try {
      const initMsg = await until(() => ev.messages.find((m) => m.type === "channels"), "initial channels event");
      expect(initMsg).toMatchObject({ type: "channels", workspaces: {}, bindings: {} });

      // Create #bugs and observe broadcast
      ev.messages.length = 0;
      const r1 = await req("POST", "/channels", { dir: projectDir, name: "  Bugs!  " });
      expect(r1.status).toBe(201);
      const bugs = (await r1.json()) as { id: string; name: string; createdAt: number };
      expect(bugs.id).toMatch(/^ch_[0-9a-f]{8}$/);
      expect(bugs.name).toBe("bugs");
      const afterCreate = await until(
        () => ev.messages.find((m) => m.type === "channels" && m.workspaces?.[projectDir]?.channels?.some((c: any) => c.id === bugs.id)),
        "channels broadcast after create",
      );
      expect(afterCreate.workspaces[projectDir]?.channels).toEqual([bugs]);

      // Duplicate create -> 409
      expect((await req("POST", "/channels", { dir: projectDir, name: "bugs" })).status).toBe(409);

      // Create second channel #ops
      const r2 = await req("POST", "/channels", { dir: projectDir, name: "ops" });
      expect(r2.status).toBe(201);
      const ops = (await r2.json()) as { id: string; name: string; createdAt: number };

      // Rename #bugs -> #triage keeping immutable id; duplicate rename -> 409
      const renamed = await req("PATCH", `/channels/${bugs.id}`, { dir: projectDir, name: "triage" });
      expect(renamed.status).toBe(200);
      expect(await renamed.json()).toMatchObject({ id: bugs.id, name: "triage" });
      expect((await req("PATCH", `/channels/${bugs.id}`, { dir: projectDir, name: "ops" })).status).toBe(409);

      // Reorder keeps #general first
      const reordered = await req("PUT", "/channels/order", { dir: projectDir, order: [ops.id] });
      expect(reordered.status).toBe(200);
      expect(((await reordered.json()) as { channels: { id: string; name: string }[] }).channels.map((c) => [c.id, c.name])).toEqual([
        ["general", "general"],
        [ops.id, "ops"],
        [bugs.id, "triage"],
      ]);

      // Create a channel in another workspace to test GET /channels?dir= scoping
      const otherCh = (await (await req("POST", "/channels", { dir: otherDir, name: "infra" })).json()) as { id: string };

      // Move and pin a thread in #triage
      const convId = "66660001-6666-4666-8666-666666666666";
      const moved = await req("PUT", "/threads/channel", { dir: projectDir, key: convId, channelId: bugs.id });
      expect(moved.status).toBe(200);
      expect(await moved.json()).toMatchObject({ workspace: projectDir, channelId: bugs.id });

      ev.messages.length = 0;
      const pinned = await req("PUT", "/threads/pin", { dir: projectDir, key: convId, pinned: true });
      expect(pinned.status).toBe(200);
      const pinnedBody = (await pinned.json()) as { workspace: string; channelId: string; pinned?: boolean; pinnedAt?: number };
      expect(pinnedBody).toMatchObject({ workspace: projectDir, channelId: bugs.id, pinned: true });
      expect(typeof pinnedBody.pinnedAt).toBe("number");

      const afterPin = await until(
        () => ev.messages.find((m) => m.type === "channels" && m.bindings?.[convId]?.pinned === true),
        "channels broadcast after pin",
      );
      expect(afterPin.bindings[convId]).toMatchObject({ workspace: projectDir, channelId: bugs.id, pinned: true });

      // GET /channels?dir= filters to requested workspace; GET /channels returns all
      const scoped = (await (await req("GET", `/channels?dir=${encodeURIComponent(projectDir)}`)).json()) as any;
      expect(Object.keys(scoped.workspaces)).toEqual([projectDir]);
      expect(scoped.bindings[convId]).toMatchObject({ channelId: bugs.id, pinned: true });

      const all = (await (await req("GET", "/channels")).json()) as any;
      expect(all.workspaces[otherDir]?.channels.map((c: any) => c.id)).toEqual([otherCh.id]);
      expect(all.workspaces[projectDir]).toBeDefined();

      // Delete #triage -> 204, broadcasts channels, moves binding back to #general preserving pinned + pinnedAt
      ev.messages.length = 0;
      expect((await req("DELETE", `/channels/${bugs.id}?dir=${encodeURIComponent(projectDir)}`)).status).toBe(204);
      const afterDel = await until(
        () => ev.messages.find((m) => m.type === "channels" && m.bindings?.[convId]?.channelId === "general"),
        "channels broadcast after delete",
      );
      expect(afterDel.bindings[convId]).toMatchObject({
        workspace: projectDir,
        channelId: "general",
        pinned: true,
        pinnedAt: pinnedBody.pinnedAt,
      });

      const afterDelGet = (await (await req("GET", `/channels?dir=${encodeURIComponent(projectDir)}`)).json()) as any;
      expect(afterDelGet.bindings[convId]).toMatchObject({ channelId: "general", pinned: true, pinnedAt: pinnedBody.pinnedAt });
    } finally {
      ev.ws.close();
    }
  });

  test("POST /sessions channelId validation/binding, multi-harness GET /conversations/:id/messages, and Codex resume", async () => {
    mkdirSync(projectDir, { recursive: true });
    mkdirSync(otherDir, { recursive: true });

    const rChan = await req("POST", "/channels", { dir: projectDir, name: "backend" });
    expect(rChan.status).toBe(201);
    const backend = (await rChan.json()) as { id: string };
    const rOtherChan = await req("POST", "/channels", { dir: otherDir, name: "other-only" });
    expect(rOtherChan.status).toBe(201);
    const otherChan = (await rOtherChan.json()) as { id: string };

    // Invalid / unknown / cross-workspace channelId fails fast with 400 without spawning a zmx session
    const beforeCount = zmxNames().length;
    for (const badChan of ["ch_deadbeef", "", 123, otherChan.id]) {
      const res = await req("POST", "/sessions", { dir: projectDir, kind: "shell", channelId: badChan });
      expect(res.status).toBe(400);
    }
    expect(zmxNames().length).toBe(beforeCount);

    // Valid channelId binds name:<started> immediately and broadcasts on /events
    const ev = await socket("/events");
    try {
      await until(() => ev.messages.find((m) => m.type === "channels"), "initial channels event");
      ev.messages.length = 0;
      const startedRes = await req("POST", "/sessions", { dir: projectDir, name: "ch-live", kind: "shell", channelId: backend.id });
      expect(startedRes.status).toBe(201);
      const { name: startedName } = (await startedRes.json()) as { name: string };
      made.push(startedName);

      const chEvent = await until(
        () => ev.messages.find((m) => m.type === "channels" && m.bindings?.[`name:${startedName}`]?.channelId === backend.id),
        "channels broadcast on POST /sessions",
      );
      expect(chEvent.bindings[`name:${startedName}`]).toMatchObject({ workspace: projectDir, channelId: backend.id });

      const sessions = (await (await api("/sessions")).json()) as any[];
      expect(sessions.find((s) => s.name === startedName)).toMatchObject({ channelId: backend.id });

      // Pinning and deleting the live session's channel broadcasts updated sessions as well
      ev.messages.length = 0;
      expect((await req("PUT", "/threads/pin", { dir: projectDir, key: `name:${startedName}`, pinned: true })).status).toBe(200);
      await until(
        () => ev.messages.find((m) => m.type === "sessions" && m.sessions?.find((s: any) => s.name === startedName)?.pinned === true),
        "sessions broadcast after pin",
      );

      ev.messages.length = 0;
      expect((await req("DELETE", `/channels/${backend.id}?dir=${encodeURIComponent(projectDir)}`)).status).toBe(204);
      await until(
        () =>
          ev.messages.find(
            (m) =>
              m.type === "sessions" &&
              m.sessions?.find((s: any) => s.name === startedName)?.channelId === "general" &&
              m.sessions?.find((s: any) => s.name === startedName)?.pinned === true,
          ),
        "sessions broadcast after channel delete",
      );
    } finally {
      ev.ws.close();
    }

    // Multi-harness GET /conversations/:id/messages (Codex + Antigravity) without spawning sessions
    const codexId = "77770001-7777-4777-8777-777777777777";
    const codexRolloutDir = join(codexHome, "sessions", "2026", "12", "13");
    mkdirSync(codexRolloutDir, { recursive: true });
    const codexRollout = join(codexRolloutDir, `rollout-2026-12-13-${codexId}.jsonl`);
    writeFileSync(
      codexRollout,
      [
        JSON.stringify({ timestamp: "2026-12-13T02:00:00.000Z", type: "event_msg", payload: { type: "item_completed", item: { type: "UserMessage", id: "cu1", content: [{ type: "input_text", text: "Check Codex past thread" }] } } }),
        JSON.stringify({ timestamp: "2026-12-13T02:00:05.000Z", type: "response_item", payload: { type: "message", id: "ca1", role: "assistant", content: [{ type: "output_text", text: "Codex past reply" }] } }),
      ].join("\n") + "\n",
    );
    mkdirSync(codexHome, { recursive: true });
    const cxDb = new Database(join(codexHome, "state_5.sqlite"));
    cxDb.run("CREATE TABLE IF NOT EXISTS threads (id TEXT PRIMARY KEY, cwd TEXT, title TEXT, model TEXT, rollout_path TEXT, updated_at_ms INTEGER)");
    cxDb.run("INSERT OR REPLACE INTO threads VALUES (?, ?, ?, ?, ?, ?)", [codexId, projectDir, "Codex past", "gpt-6.2-astra", codexRollout, 1765591205000]);
    cxDb.close();

    const agyId = "88880001-8888-4888-8888-888888888888";
    const agyLogs = join(agyHome, "brain", agyId, ".system_generated", "logs");
    mkdirSync(agyLogs, { recursive: true });
    writeFileSync(
      join(agyLogs, "transcript.jsonl"),
      [
        JSON.stringify({ step_index: 1, type: "USER_INPUT", created_at: "2026-12-13T02:01:00Z", content: "<USER_REQUEST>\nCheck Agy past thread\n</USER_REQUEST>" }),
        JSON.stringify({ step_index: 2, type: "PLANNER_RESPONSE", created_at: "2026-12-13T02:01:05Z", content: "Agy past reply" }),
      ].join("\n") + "\n",
    );

    const beforePastCount = zmxNames().length;
    const cxPast = await api(`/conversations/${codexId}/messages?dir=${encodeURIComponent(projectDir)}`);
    expect(cxPast.status).toBe(200);
    expect(((await cxPast.json()) as any[]).map((m) => [m.role, m.text])).toEqual([
      ["user", "Check Codex past thread"],
      ["assistant", "Codex past reply"],
    ]);

    const agyPast = await api(`/conversations/${agyId}/messages?dir=${encodeURIComponent(projectDir)}`);
    expect(agyPast.status).toBe(200);
    expect(((await agyPast.json()) as any[]).map((m) => [m.role, m.text])).toEqual([
      ["user", "Check Agy past thread"],
      ["assistant", "Agy past reply"],
    ]);
    expect(zmxNames().length).toBe(beforePastCount);

    // POST /sessions supports auto-detected Codex resume (kind omitted) and explicit kind: "codex"
    const resAuto = await req("POST", "/sessions", { dir: projectDir, name: "cx-auto", resume: codexId });
    expect(resAuto.status).toBe(201);
    const { name: cxAutoName } = (await resAuto.json()) as { name: string };
    made.push(cxAutoName);
    const cxAttach = await socket(`/sessions/${cxAutoName}/attach`);
    await until(() => flat(cxAttach.text).includes(`resume ${codexId}`), "codex resume args");
    cxAttach.ws.close();
    const afterResumeSessions = (await (await api("/sessions")).json()) as any[];
    expect(afterResumeSessions.find((s) => s.name === cxAutoName)).toMatchObject({ kind: "codex" });

    const codexId2 = "99990001-9999-4999-8999-999999999999";
    const resExplicit = await req("POST", "/sessions", { dir: projectDir, name: "cx-explicit", kind: "codex", resume: codexId2 });
    expect(resExplicit.status).toBe(201);
    const { name: cxExplicitName } = (await resExplicit.json()) as { name: string };
    made.push(cxExplicitName);
    const cxAttach2 = await socket(`/sessions/${cxExplicitName}/attach`);
    await until(() => flat(cxAttach2.text).includes(`resume ${codexId2}`), "explicit codex resume args");
    cxAttach2.ws.close();
  }, 30000);

  test("coordinator HTTP API (messages, wake, model), /events broadcasts, DELETE cleanup, and CLI --dir/--channel flags", async () => {
    const coordProj = join(homeDir, "coord-proj");
    const coordOther = join(homeDir, "coord-other");
    mkdirSync(coordProj, { recursive: true });
    mkdirSync(coordOther, { recursive: true });

    const rCh = await req("POST", "/channels", { dir: coordProj, name: "ops" });
    expect(rCh.status).toBe(201);
    const ops = (await rCh.json()) as { id: string; name: string };
    const rOtherCh = await req("POST", "/channels", { dir: coordOther, name: "side" });
    expect(rOtherCh.status).toBe(201);
    const side = (await rOtherCh.json()) as { id: string; name: string };

    const opsCoordName = coordinatorName(coordProj, ops.id);
    const genCoordName = coordinatorName(coordProj, "general");
    const opsCoordDir = coordinatorDir(coordProj, ops.id, tmp);

    // 401 without token
    expect((await req("GET", `/channels/${ops.id}/coordinator/messages?dir=${encodeURIComponent(coordProj)}`, undefined, false)).status).toBe(401);
    expect((await req("POST", `/channels/${ops.id}/coordinator/wake`, { dir: coordProj }, false)).status).toBe(401);
    expect((await req("PUT", `/channels/${ops.id}/coordinator/model`, { dir: coordProj, model: "opus" }, false)).status).toBe(401);

    // 403 outside home
    expect((await req("GET", `/channels/${ops.id}/coordinator/messages?dir=${encodeURIComponent(tmp)}`)).status).toBe(403);
    expect((await req("POST", `/channels/${ops.id}/coordinator/wake`, { dir: tmp })).status).toBe(403);
    expect((await req("PUT", `/channels/${ops.id}/coordinator/model`, { dir: tmp, model: "opus" })).status).toBe(403);

    // 400 validation & 404 unknown channel
    expect((await req("GET", `/channels/${ops.id}/coordinator/messages`)).status).toBe(400);
    expect((await req("POST", `/channels/${ops.id}/coordinator/wake`, {})).status).toBe(400);
    expect((await req("PUT", `/channels/${ops.id}/coordinator/model`, {})).status).toBe(400);
    expect((await req("PUT", `/channels/${ops.id}/coordinator/model`, { dir: coordProj, model: "--bad" })).status).toBe(400);
    expect((await req("PUT", `/channels/${ops.id}/coordinator/model`, { dir: coordProj, model: "bad model!" })).status).toBe(400);
    expect((await req("PUT", `/channels/${ops.id}/coordinator/model`, { dir: coordProj, model: 123 })).status).toBe(400);
    expect((await req("GET", `/channels/ch_00000000/coordinator/messages?dir=${encodeURIComponent(coordProj)}`)).status).toBe(404);
    expect((await req("POST", "/channels/ch_00000000/coordinator/wake", { dir: coordProj })).status).toBe(404);
    expect((await req("PUT", "/channels/ch_00000000/coordinator/model", { dir: coordProj, model: "opus" })).status).toBe(404);

    // Asleep coordinator with no transcript returns { name, running: false, messages: [] } without spawning
    const beforeCount = zmxNames().length;
    const asleepRes = await req("GET", `/channels/general/coordinator/messages?dir=${encodeURIComponent(coordProj)}`);
    expect(asleepRes.status).toBe(200);
    expect(await asleepRes.json()).toEqual({ name: genCoordName, running: false, messages: [] });
    expect(zmxNames().length).toBe(beforeCount);

    // With a transcript on disk, GET /messages reads it while asleep
    const claudeDir = join(tmp, "claude");
    const coordProjClaudeDir = join(claudeDir, "projects", projectFolderName(realDir(opsCoordDir)));
    mkdirSync(coordProjClaudeDir, { recursive: true });
    writeFileSync(
      join(coordProjClaudeDir, "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa.jsonl"),
      [
        JSON.stringify({ type: "user", uuid: "cu1", timestamp: "2026-12-13T10:00:00.000Z", message: { role: "user", content: "status?" } }),
        JSON.stringify({ type: "assistant", uuid: "ca1", timestamp: "2026-12-13T10:00:05.000Z", message: { role: "assistant", content: [{ type: "text", text: "All quiet." }] } }),
      ].join("\n") + "\n",
    );

    const ev = await socket("/events");
    try {
      const initEv = await until(() => ev.messages.find((m) => m.type === "channels"), "initial channels event with coordinators");
      expect(initEv).toHaveProperty("coordinators");

      // PUT /model persists model, broadcasts channels with coordinators, and clears on "" / null
      ev.messages.length = 0;
      const setModelRes = await req("PUT", `/channels/${ops.id}/coordinator/model`, { dir: coordProj, model: "opus" });
      expect(setModelRes.status).toBe(200);
      expect(await setModelRes.json()).toEqual({ model: "opus" });
      const evModel = await until(
        () => ev.messages.find((m) => m.type === "channels" && m.coordinators?.[opsCoordName]?.model === "opus"),
        "channels broadcast with coordinator model",
      );
      expect(evModel.coordinators[opsCoordName]).toMatchObject({ workspace: coordProj, channelId: ops.id, model: "opus" });

      const readWithModel = await req("GET", `/channels/${ops.id}/coordinator/messages?dir=${encodeURIComponent(coordProj)}`);
      expect(readWithModel.status).toBe(200);
      const readBody = (await readWithModel.json()) as { name: string; running: boolean; model?: string; messages: any[] };
      expect(readBody.name).toBe(opsCoordName);
      expect(readBody.running).toBe(false);
      expect(readBody.model).toBe("opus");
      expect(readBody.messages.map((m) => [m.role, m.text])).toEqual([
        ["user", "status?"],
        ["assistant", "All quiet."],
      ]);

      // Clear with "" then set again and clear with null
      const clearEmpty = await req("PUT", `/channels/${ops.id}/coordinator/model`, { dir: coordProj, model: "" });
      expect(clearEmpty.status).toBe(200);
      expect(await clearEmpty.json()).toEqual({});
      await until(
        () => ev.messages.find((m) => m.type === "channels" && m.coordinators?.[opsCoordName] && m.coordinators[opsCoordName].model === undefined),
        "channels broadcast after clearing model",
      );

      expect((await req("PUT", `/channels/${ops.id}/coordinator/model`, { dir: coordProj, model: "sonnet" })).status).toBe(200);
      expect(await (await req("PUT", `/channels/${ops.id}/coordinator/model`, { dir: coordProj, model: null })).json()).toEqual({});
      expect((await req("PUT", `/channels/${ops.id}/coordinator/model`, { dir: coordProj, model: "opus" })).status).toBe(200);

      // POST /wake starts coordinator, refreshes snapshot, broadcasts channels + sessions, second wake returns woke: false
      ev.messages.length = 0;
      const wakeRes = await req("POST", `/channels/${ops.id}/coordinator/wake`, { dir: coordProj });
      expect(wakeRes.status).toBe(200);
      expect(await wakeRes.json()).toEqual({ name: opsCoordName, woke: true, model: "opus" });
      made.push(opsCoordName);

      await until(
        () => ev.messages.find((m) => m.type === "sessions" && m.sessions?.some((s: any) => s.name === opsCoordName)),
        "sessions broadcast after coordinator wake",
      );
      expect(existsSync(join(tmp, "channel-snapshots.json"))).toBe(true);

      const secondWake = await req("POST", `/channels/${ops.id}/coordinator/wake`, { dir: coordProj });
      expect(secondWake.status).toBe(200);
      expect(await secondWake.json()).toEqual({ name: opsCoordName, woke: false, model: "opus" });

      const awakeMsgs = await (await req("GET", `/channels/${ops.id}/coordinator/messages?dir=${encodeURIComponent(coordProj)}`)).json();
      expect(awakeMsgs.running).toBe(true);

      // Model change stops an idle (state === "done") coordinator and publishes sessions update
      mkdirSync(join(tmp, "status"), { recursive: true });
      const statusFile = join(tmp, "status", `${opsCoordName}.json`);
      writeFileSync(statusFile, JSON.stringify({ state: "done", at: Date.now() }));
      await until(async () => {
        const list = (await (await api("/sessions")).json()) as any[];
        return list.find((s) => s.name === opsCoordName)?.state === "done";
      }, "coordinator state=done");

      ev.messages.length = 0;
      expect((await req("PUT", `/channels/${ops.id}/coordinator/model`, { dir: coordProj, model: "haiku" })).status).toBe(200);
      await until(
        () => ev.messages.find((m) => m.type === "sessions" && !m.sessions?.some((s: any) => s.name === opsCoordName)),
        "sessions broadcast after idle coordinator stopped for model change",
      );
      rmSync(statusFile, { force: true });

      // Wake again before testing CLI + DELETE cleanup
      const wakeAgain = await req("POST", `/channels/${ops.id}/coordinator/wake`, { dir: coordProj });
      expect(wakeAgain.status).toBe(200);
      expect(await wakeAgain.json()).toEqual({ name: opsCoordName, woke: true, model: "haiku" });

      // CLI: blimpd start <dir> --channel <id> ... places session in that channel
      const startedOps = await cli(["start", coordProj, "--channel", ops.id, "ops-task"]);
      expect(startedOps.code).toBe(0);
      const opsThreadName = startedOps.out.match(/^started (\S+) in /)![1];
      made.push(opsThreadName);

      const startedOther = await cli(["start", coordOther, "--channel", side.id, "other-task"]);
      expect(startedOther.code).toBe(0);
      const otherThreadName = startedOther.out.match(/^started (\S+) in /)![1];
      made.push(otherThreadName);

      expect((await cli(["start", coordProj, "--channel", "ch_00000000", "nope"])).code).toBe(1);
      expect((await cli(["start", coordProj, "--channel"])).code).toBe(1);

      // CLI: blimpd overview --dir --channel filters cleanly and never lists coordinator sessions
      const ovScoped = await cli(["overview", "--dir", coordProj, "--channel", ops.id]);
      expect(ovScoped.code).toBe(0);
      expect(ovScoped.out).toContain(opsThreadName);
      expect(ovScoped.out).not.toContain(otherThreadName);
      expect(ovScoped.out).not.toContain(opsCoordName);

      // DELETE /channels/:id kills running coordinator and deletes coordinators[coordName]
      ev.messages.length = 0;
      expect((await req("DELETE", `/channels/${ops.id}?dir=${encodeURIComponent(coordProj)}`)).status).toBe(204);
      expect(zmxNames()).not.toContain(opsCoordName);
      const afterDeleteAll = (await (await req("GET", "/channels")).json()) as any;
      expect(afterDeleteAll.coordinators?.[opsCoordName]).toBeUndefined();
      await until(
        () => ev.messages.find((m) => m.type === "channels" && !m.coordinators?.[opsCoordName]),
        "channels broadcast after coordinator channel delete",
      );
      await until(
        () => ev.messages.find((m) => m.type === "sessions" && !m.sessions?.some((s: any) => s.name === opsCoordName)),
        "sessions broadcast after coordinator channel delete",
      );
    } finally {
      ev.ws.close();
      zmx("kill", opsCoordName, "--force");
    }
  }, 30000);
});

describe("schedules", () => {
  const schedProj = join(homeDir, "sched-proj");
  const schedOther = join(homeDir, "sched-other");
  const schedFile = join(schedProj, "note.txt");

  const req = (method: string, path: string, body?: unknown, auth = true) =>
    api(
      path,
      {
        method,
        ...(body !== undefined ? { body: typeof body === "string" ? body : JSON.stringify(body), headers: { "Content-Type": "application/json" } } : {}),
      },
      auth,
    );

  test("HTTP CRUD, harness validation, /schedules/:id/run + 409, /bot-posts, /events broadcasts, DELETE /channels cleanup, and CLI", async () => {
    mkdirSync(schedProj, { recursive: true });
    mkdirSync(schedOther, { recursive: true });
    writeFileSync(schedFile, "hello\n");

    const bugsRes = await req("POST", "/channels", { dir: schedProj, name: "bugs" });
    expect(bugsRes.status).toBe(201);
    const bugs = (await bugsRes.json()) as { id: string; name: string };
    const otherChRes = await req("POST", "/channels", { dir: schedOther, name: "side" });
    expect(otherChRes.status).toBe(201);
    const side = (await otherChRes.json()) as { id: string; name: string };

    // 401 without token
    expect((await req("GET", "/schedules", undefined, false)).status).toBe(401);
    expect((await req("POST", "/schedules", { dir: schedProj, name: "a", schedule: { kind: "every", minutes: 5 }, action: { kind: "shell", command: "echo hi" } }, false)).status).toBe(401);
    expect((await req("PATCH", "/schedules/job_00000000", { enabled: false }, false)).status).toBe(401);
    expect((await req("DELETE", "/schedules/job_00000000", undefined, false)).status).toBe(401);
    expect((await req("POST", "/schedules/job_00000000/run", undefined, false)).status).toBe(401);
    expect((await req("GET", "/bot-posts", undefined, false)).status).toBe(401);
    expect((await req("POST", "/bot-posts/seen", { dir: schedProj }, false)).status).toBe(401);
    expect((await req("DELETE", "/bot-posts/post_00000000", undefined, false)).status).toBe(401);

    // 403 outside home
    expect((await req("GET", `/schedules?dir=${encodeURIComponent(tmp)}`)).status).toBe(403);
    expect((await req("POST", "/schedules", { dir: tmp, name: "a", schedule: { kind: "every", minutes: 5 }, action: { kind: "shell", command: "echo hi" } })).status).toBe(403);
    expect((await req("GET", `/bot-posts?dir=${encodeURIComponent(tmp)}`)).status).toBe(403);
    expect((await req("POST", "/bot-posts/seen", { dir: tmp })).status).toBe(403);

    // 400/404 validation
    expect((await req("POST", "/schedules", { dir: schedFile, name: "a", schedule: { kind: "every", minutes: 5 }, action: { kind: "shell", command: "echo hi" } })).status).toBe(400);
    expect((await req("POST", "/schedules", { dir: schedProj, channelId: "ch_00000000", name: "a", schedule: { kind: "every", minutes: 5 }, action: { kind: "shell", command: "echo hi" } })).status).toBe(400);
    expect((await req("POST", "/schedules", { dir: schedProj, channelId: side.id, name: "a", schedule: { kind: "every", minutes: 5 }, action: { kind: "shell", command: "echo hi" } })).status).toBe(400);

    for (const badKind of ["shell", "run", "codex-login", "unknown-kind"]) {
      const r = await req("POST", "/schedules", {
        dir: schedProj,
        name: "Bad prompt",
        schedule: { kind: "every", minutes: 5 },
        action: { kind: "prompt", prompt: "check", harnessKind: badKind, mode: "fresh", permission: "readonly" },
      });
      expect(r.status).toBe(400);
    }

    expect((await req("PATCH", "/schedules/job_00000000", { enabled: false })).status).toBe(404);
    expect((await req("DELETE", "/schedules/job_00000000")).status).toBe(404);
    expect((await req("POST", "/schedules/job_00000000/run")).status).toBe(404);
    expect((await req("DELETE", "/bot-posts/post_00000000")).status).toBe(404);

    for (const badLimit of ["0", "501", "1.5", "abc"]) {
      expect((await req("GET", `/bot-posts?limit=${badLimit}`)).status).toBe(400);
    }
    expect((await req("GET", "/schedules?channelId=bad")).status).toBe(400);
    expect((await req("GET", "/bot-posts?channelId=bad")).status).toBe(400);
    for (const badSeen of [{}, { channelId: "general" }, { dir: schedProj, channelId: "bad" }, { ids: [] }, { ids: [""] }, { ids: [123] }]) {
      expect((await req("POST", "/bot-posts/seen", badSeen)).status).toBe(400);
    }

    // Built-in non-shell kinds and Claude/Antigravity custom kinds in kinds.json are accepted on POST/PATCH /schedules;
    // unsupported custom kinds (e.g. plain aider script) are rejected with 400
    const kindsPath = join(tmp, "kinds.json");
    writeFileSync(
      kindsPath,
      JSON.stringify({
        kinds: [
          { id: "custom-claude", label: "Custom Claude", command: ["claude-alt"], kind: "claude" },
          { id: "custom-agy", label: "Custom AGY", command: ["agy"] },
          { id: "aider", label: "Aider", command: ["aider"] },
        ],
      }),
    );
    const createdPromptIds: string[] = [];
    try {
      for (const harnessKind of ["claude", "claude-glm", "codex", "antigravity", "custom-claude", "custom-agy"]) {
        const pr = await req("POST", "/schedules", {
          dir: schedProj,
          name: `Prompt ${harnessKind}`,
          enabled: false,
          schedule: { kind: "every", minutes: 60 },
          action: { kind: "prompt", prompt: "Inspect status", harnessKind, mode: "fresh", permission: "readonly" },
        });
        expect(pr.status).toBe(201);
        createdPromptIds.push(((await pr.json()) as { id: string }).id);
      }
      // Unsupported custom kind is rejected on POST and PATCH with 400
      expect(
        (
          await req("POST", "/schedules", {
            dir: schedProj,
            name: "Unsupported custom prompt",
            schedule: { kind: "every", minutes: 60 },
            action: { kind: "prompt", prompt: "Inspect status", harnessKind: "aider", mode: "fresh", permission: "readonly" },
          })
        ).status,
      ).toBe(400);
      expect(
        (
          await req("PATCH", `/schedules/${createdPromptIds[0]}`, {
            action: { kind: "prompt", prompt: "Inspect", harnessKind: "aider", mode: "fresh", permission: "readonly" },
          })
        ).status,
      ).toBe(400);
      // PATCH rejects invalid harnessKind and unknown/cross-workspace channelId
      expect(
        (
          await req("PATCH", `/schedules/${createdPromptIds[0]}`, {
            action: { kind: "prompt", prompt: "Inspect", harnessKind: "shell", mode: "fresh", permission: "readonly" },
          })
        ).status,
      ).toBe(400);
      expect((await req("PATCH", `/schedules/${createdPromptIds[0]}`, { channelId: side.id })).status).toBe(400);
      for (const id of createdPromptIds) {
        expect((await req("DELETE", `/schedules/${id}`)).status).toBe(204);
      }
    } finally {
      rmSync(kindsPath, { force: true });
    }

    // Connect /events and observe initial schedules + bot-posts messages
    const ev = await socket("/events");
    try {
      const initScheds = await until(() => ev.messages.find((m) => m.type === "schedules"), "initial schedules event");
      expect(initScheds).toMatchObject({ type: "schedules", schedules: expect.any(Array), runningIds: expect.any(Array) });
      const initPosts = await until(() => ev.messages.find((m) => m.type === "bot-posts"), "initial bot-posts event");
      expect(initPosts).toMatchObject({ type: "bot-posts", posts: expect.any(Array) });

      // Create shell job in #bugs and verify broadcast
      ev.messages.length = 0;
      const createRes = await req("POST", "/schedules", {
        dir: schedProj,
        channelId: bugs.id,
        name: "Echo check",
        schedule: { kind: "every", minutes: 10 },
        action: { kind: "shell", command: "sleep 0.25 && echo shell-green-ok" },
      });
      expect(createRes.status).toBe(201);
      const job = (await createRes.json()) as { id: string; channelId: string; name: string };
      expect(job.channelId).toBe(bugs.id);

      await until(
        () => ev.messages.find((m) => m.type === "schedules" && m.schedules?.some((j: any) => j.id === job.id)),
        "schedules broadcast after create",
      );

      // PATCH updates name and broadcasts
      ev.messages.length = 0;
      const patchRes = await req("PATCH", `/schedules/${job.id}`, { name: "Echo check v2" });
      expect(patchRes.status).toBe(200);
      expect(((await patchRes.json()) as { name: string }).name).toBe("Echo check v2");
      await until(
        () => ev.messages.find((m) => m.type === "schedules" && m.schedules?.find((j: any) => j.id === job.id)?.name === "Echo check v2"),
        "schedules broadcast after patch",
      );

      // POST /schedules/:id/run returns 202 immediately, returns 409 while running, and broadcasts running -> ok
      ev.messages.length = 0;
      const runRes = await req("POST", `/schedules/${job.id}/run`);
      expect(runRes.status).toBe(202);
      const runBody = (await runRes.json()) as { post: { id: string; status: string } };
      expect(runBody.post.status).toBe("running");

      expect((await req("POST", `/schedules/${job.id}/run`)).status).toBe(409);

      const runningScoped = (await (await req("GET", `/schedules?dir=${encodeURIComponent(schedProj)}&channelId=${bugs.id}`)).json()) as { schedules: any[]; runningIds: string[] };
      expect(runningScoped.schedules.map((j) => j.id)).toEqual([job.id]);
      expect(runningScoped.runningIds).toEqual([job.id]);
      const otherScoped = (await (await req("GET", `/schedules?dir=${encodeURIComponent(schedOther)}`)).json()) as { schedules: any[]; runningIds: string[] };
      expect(otherScoped.runningIds).toEqual([]);

      await until(
        () => ev.messages.find((m) => m.type === "schedules" && m.runningIds?.includes(job.id)),
        "schedules broadcast with runningIds",
      );
      const okPostsEv = await until(
        () =>
          ev.messages.find(
            (m) => m.type === "bot-posts" && m.posts?.find((p: any) => p.id === runBody.post.id)?.status === "ok",
          ),
        "bot-posts broadcast after green shell job finishes",
        10000,
      );
      const okPost = okPostsEv.posts.find((p: any) => p.id === runBody.post.id);
      expect(okPost.output).toContain("shell-green-ok");
      expect(okPost.unread).toBeUndefined(); // quiet when green

      await until(
        () =>
          ev.messages.find(
            (m) =>
              m.type === "schedules" &&
              !m.runningIds?.includes(job.id) &&
              m.schedules?.find((j: any) => j.id === job.id)?.lastStatus === "ok",
          ),
        "schedules broadcast after job finishes",
      );

      // Failing shell job creates unread error bot post
      const failJobRes = await req("POST", "/schedules", {
        dir: schedProj,
        channelId: bugs.id,
        name: "Failing check",
        enabled: false,
        schedule: { kind: "every", minutes: 30 },
        action: { kind: "shell", command: "echo shell-boom && exit 2" },
      });
      expect(failJobRes.status).toBe(201);
      const failJob = (await failJobRes.json()) as { id: string };

      ev.messages.length = 0;
      const failRunRes = await req("POST", `/schedules/${failJob.id}/run`);
      expect(failRunRes.status).toBe(202);
      const failPostId = ((await failRunRes.json()) as { post: { id: string } }).post.id;

      const errPostsEv = await until(
        () =>
          ev.messages.find(
            (m) => m.type === "bot-posts" && m.posts?.find((p: any) => p.id === failPostId)?.status === "error",
          ),
        "bot-posts broadcast after failing shell job",
        10000,
      );
      const errPost = errPostsEv.posts.find((p: any) => p.id === failPostId);
      expect(errPost.exitCode).toBe(2);
      expect(errPost.unread).toBe(true);

      // GET /bot-posts scoping and limit
      const scopedPosts = (await (
        await req("GET", `/bot-posts?dir=${encodeURIComponent(schedProj)}&channelId=${bugs.id}&limit=1`)
      ).json()) as { posts: any[] };
      expect(scopedPosts.posts).toHaveLength(1);
      expect(scopedPosts.posts[0].id).toBe(failPostId);

      // POST /bot-posts/seen marks unread post seen and broadcasts bot-posts
      ev.messages.length = 0;
      const seenRes = await req("POST", "/bot-posts/seen", { dir: schedProj, channelId: bugs.id });
      expect(seenRes.status).toBe(200);
      expect(await seenRes.json()).toEqual({ count: 1 });
      await until(
        () =>
          ev.messages.find(
            (m) => m.type === "bot-posts" && m.posts?.find((p: any) => p.id === failPostId)?.unread === undefined,
          ),
        "bot-posts broadcast after seen",
      );
      expect(await (await req("POST", "/bot-posts/seen", { ids: [failPostId] })).json()).toEqual({ count: 0 });

      // DELETE /channels/:id deletes schedules in that channel and moves bot posts to #general
      ev.messages.length = 0;
      expect((await req("DELETE", `/channels/${bugs.id}?dir=${encodeURIComponent(schedProj)}`)).status).toBe(204);
      await until(
        () =>
          ev.messages.find(
            (m) =>
              m.type === "schedules" &&
              !m.schedules?.some((j: any) => j.id === job.id || j.id === failJob.id),
          ),
        "schedules broadcast after channel delete",
      );
      await until(
        () =>
          ev.messages.find(
            (m) =>
              m.type === "bot-posts" &&
              m.posts?.find((p: any) => p.id === runBody.post.id)?.channelId === "general" &&
              m.posts?.find((p: any) => p.id === failPostId)?.channelId === "general",
          ),
        "bot-posts moved to general after channel delete",
      );

      const remainingScheds = (await (await req("GET", `/schedules?dir=${encodeURIComponent(schedProj)}`)).json()) as { schedules: any[] };
      expect(remainingScheds.schedules.some((j) => j.id === job.id || j.id === failJob.id)).toBe(false);

      // DELETE /bot-posts/:id deletes post and broadcasts
      ev.messages.length = 0;
      expect((await req("DELETE", `/bot-posts/${failPostId}`)).status).toBe(204);
      await until(
        () => ev.messages.find((m) => m.type === "bot-posts" && !m.posts?.some((p: any) => p.id === failPostId)),
        "bot-posts broadcast after delete",
      );
      expect((await req("DELETE", `/bot-posts/${runBody.post.id}`)).status).toBe(204);

      // CLI integration: blimpd schedule add/list/pause/resume/run/delete with channel slug
      const opsRes = await req("POST", "/channels", { dir: schedProj, name: "ops" });
      expect(opsRes.status).toBe(201);
      const ops = (await opsRes.json()) as { id: string };

      const cliAdd = await cli([
        "schedule",
        "add",
        "--dir",
        schedProj,
        "--channel",
        "ops",
        "--name",
        "CLI job",
        "--every",
        "20",
        "--command",
        "echo cli-ok",
      ]);
      expect(cliAdd.code).toBe(0);
      const cliJobId = cliAdd.out.match(/(job_[0-9a-f]{8})/)![1];

      const cliList = await cli(["schedule", "list", "--dir", schedProj, "--channel", "ops"]);
      expect(cliList.code).toBe(0);
      expect(cliList.out).toContain(cliJobId);
      expect(cliList.out).toContain("#ops");

      expect((await cli(["schedule", "pause", cliJobId])).code).toBe(0);
      await until(
        () => ev.messages.find((m) => m.type === "schedules" && m.schedules?.find((j: any) => j.id === cliJobId)?.enabled === false),
        "schedules broadcast after cli pause",
      );
      expect((await cli(["schedule", "resume", cliJobId])).code).toBe(0);
      await until(
        () => ev.messages.find((m) => m.type === "schedules" && m.schedules?.find((j: any) => j.id === cliJobId)?.enabled === true),
        "schedules broadcast after cli resume",
      );
      expect((await cli(["schedule", "run", cliJobId])).code).toBe(0);
      await until(
        () => ev.messages.find((m) => m.type === "bot-posts" && m.posts?.some((p: any) => p.jobId === cliJobId && p.status === "ok")),
        "cli job completion",
        10000,
      );
      ev.messages.length = 0;
      expect((await cli(["schedule", "delete", cliJobId])).code).toBe(0);
      await until(
        () => ev.messages.find((m) => m.type === "schedules" && !m.schedules?.some((j: any) => j.id === cliJobId)),
        "schedules broadcast after cli delete",
      );
      expect((await req("DELETE", `/channels/${ops.id}?dir=${encodeURIComponent(schedProj)}`)).status).toBe(204);
    } finally {
      ev.ws.close();
    }
  }, 30000);

  test("GET /activity/recent requires auth, merges cross-workspace conversations, and clamps limit", async () => {
    const actA = join(homeDir, "act-proj-a");
    const actB = join(homeDir, "act-proj-b");
    mkdirSync(actA, { recursive: true });
    mkdirSync(actB, { recursive: true });

    const claudeDir = join(tmp, "claude");
    const writeT = (dir: string, id: string, mtimeSec: number, title: string) => {
      const folder = join(claudeDir, "projects", projectFolderName(realDir(dir)));
      mkdirSync(folder, { recursive: true });
      const file = join(folder, `${id}.jsonl`);
      writeFileSync(
        file,
        [
          JSON.stringify({ type: "user", cwd: dir, message: { content: `prompt ${title}` } }),
          JSON.stringify({ type: "custom-title", customTitle: title }),
        ].join("\n") + "\n",
      );
      utimesSync(file, mtimeSec, mtimeSec);
    };

    const nowSec = Math.floor(Date.now() / 1000);
    writeT(actA, "aaaaaaaa-1111-4111-8111-111111111111", nowSec - 20, "Activity A");
    writeT(actB, "bbbbbbbb-2222-4222-8222-222222222222", nowSec - 10, "Activity B");

    // 401 without auth
    expect((await req("GET", "/activity/recent", undefined, false)).status).toBe(401);

    const res = await req("GET", "/activity/recent?limit=2");
    expect(res.status).toBe(200);
    const body = (await res.json()) as { items: { workspace: string; title: string; sessionId: string }[]; folders: { dir: string; lastUsed: number }[] };
    expect(body.items.length).toBeLessThanOrEqual(2);
    expect(body.items[0]).toMatchObject({ workspace: realDir(actB), title: "Activity B" });
    expect(body.items[1]).toMatchObject({ workspace: realDir(actA), title: "Activity A" });
    expect(body.folders.map((f) => f.dir)).toContain(realDir(actA));
    expect(body.folders.map((f) => f.dir)).toContain(realDir(actB));
  });
});
