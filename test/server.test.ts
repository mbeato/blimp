// Server integration tests (part 1): usage, auth/tokens, terminal, chat, starting sessions, handoff.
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
import { createServerHarness } from "./helpers/server-harness";

const { tmp, sock, env, tag, made, homeDir, fakeShell, fakeBin, mainTs, zmx, zmxNames, until, settled, shSession, api, socket, type, flat, clients, cli, getToken } = createServerHarness("s1");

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
    expect(getToken()).toMatch(/^[0-9a-f]{64}$/);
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

  test("temporary chat screenshots are read-only, Mac-only and limited to real images under /tmp", async () => {
    const path = `/tmp/blimp-preview-${crypto.randomUUID()}.png`;
    const url = "/chat/temp-image?path=" + path;
    const bytes = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64");
    const dir = mkdtempSync("/tmp/blimp-screenshots-");
    writeFileSync(path, bytes, { flag: "wx" });
    try {
      writeFileSync(phoneFile, phone + "\n", { mode: 0o600 });
      expect((await asPhone(url)).status).toBe(403);
      expect((await api(url, {}, false)).status).toBe(401);
      expect((await api("/fs/file?path=" + path)).status).toBe(403);
      expect((await api("/chat/temp-image?path=/tmp/sub/../file.png")).status).toBe(400);
      const res = await api(url);
      expect(res.headers.get("content-type")).toBe("image/png");
      expect(Buffer.from(await res.arrayBuffer())).toEqual(bytes);
      mkdirSync(join(dir, "live-use"));
      const nested = join(dir, "live-use", "wallet.png");
      const preview = "/chat/temp-image?path=" + nested;
      writeFileSync(nested, bytes);
      expect((await asPhone(preview)).status).toBe(403);
      expect((await api("/fs/file?path=" + nested)).status).toBe(403);
      const image = await api(preview);
      expect(image.status).toBe(200);
      expect(Buffer.from(await image.arrayBuffer())).toEqual(bytes);
      if (process.platform === "darwin") {
        expect((await api("/chat/temp-image?path=/private" + nested)).status).toBe(200);
      }
      symlinkSync(join(dir, "live-use"), join(dir, "alias"));
      expect((await api(preview.replace("live-use", "alias"))).status).toBe(403);
      symlinkSync(path, nested + ".png");
      expect((await api(preview + ".png")).status).toBe(403);
      expect((await api(preview + ".svg")).status).toBe(400);
      symlinkSync(path, path + ".png");
      expect((await api(url + ".png")).status).toBe(403);
      writeFileSync(path, "not an image");
      expect((await api(url)).status).toBe(415);
    } finally {
      rmSync(dir, { recursive: true, force: true });
      for (const file of [path, path + ".png", phoneFile]) rmSync(file, { force: true });
    }
  });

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
    const r = await api(`/sessions/${tag}-nope/attach?token=${getToken()}`);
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
    const child = Bun.spawn(["bun", script, sock, `/sessions/${name}/attach?token=${getToken()}`, go], { stdout: "pipe", stderr: "inherit" });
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
    expect((await api(`/sessions/${tag}-none/chat?token=${getToken()}`)).status).toBe(404);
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

