// Starts a test blimpd on a temp socket and an SSH tunnel to it, the same tunnel the Rust shell
// builds. The specs read where to find them from the environment (workers inherit it).
// Max's own blimpd (~/.blimp), Claude settings and home folder are never touched: the socket,
// token, hook status files, CLAUDE_CONFIG_DIR and the test blimpd's home all live in the temp folder.

import { spawn, type ChildProcess } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { connect, createServer, type Socket } from "node:net";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { killTestSessions } from "./helpers";

const repo = join(import.meta.dirname, "../..");

async function until(what: string, ok: () => boolean | Promise<boolean>, ms = 15_000) {
  for (const end = Date.now() + ms; Date.now() < end; await new Promise((r) => setTimeout(r, 100))) {
    if (await Promise.resolve().then(ok).catch(() => false)) return;
  }
  throw new Error(`e2e setup: timed out waiting for ${what}`);
}

const freePort = () =>
  new Promise<number>((resolve, reject) => {
    const s = createServer().listen(0, "127.0.0.1", () => {
      const { port } = s.address() as { port: number };
      s.close(() => resolve(port));
    });
    s.on("error", reject);
  });

function forwardUnix(sock: string): Promise<{ port: number; close: () => void }> {
  return new Promise((resolve, reject) => {
    const sockets = new Set<Socket>();
    const server = createServer((client) => {
      const upstream = connect(sock);
      sockets.add(client);
      sockets.add(upstream);
      const drop = () => {
        sockets.delete(client);
        sockets.delete(upstream);
        client.destroy();
        upstream.destroy();
      };
      client.on("error", drop);
      upstream.on("error", drop);
      client.on("close", () => {
        sockets.delete(client);
        upstream.end();
      });
      upstream.on("close", () => {
        sockets.delete(upstream);
        client.end();
      });
      client.pipe(upstream);
      upstream.pipe(client);
    });
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", reject);
      server.on("error", () => {});
      const { port } = server.address() as { port: number };
      resolve({
        port,
        close: () => {
          for (const s of sockets) s.destroy();
          sockets.clear();
          server.close();
        },
      });
    });
  });
}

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

export default async function setup() {
  process.env.PATH = `${join(homedir(), ".local/bin")}:${join(homedir(), ".bun/bin")}:${process.env.PATH}`;
  // Inside a zmx session, `zmx attach` would switch sessions instead of creating one.
  delete process.env.ZMX_SESSION;
  // Its own zmx socket folder (short, for zmx's socket-path limit), so test sessions never show in
  // the live session list. The workers inherit it.
  const zmxDir = mkdtempSync("/tmp/bz-");
  process.env.ZMX_DIR = zmxDir;

  const tmp = realpathSync(mkdtempSync(join(tmpdir(), "blimpe2e-")));
  chmodSync(tmp, 0o700);
  const sock = join(tmp, "blimpd.sock");
  mkdirSync(join(tmp, "claude"));
  // The test blimpd's home, where the fixture folders go: blimpd serves nothing outside home.
  // The app shows them as ~/<name>, as a real user's folders would look in the screenshots.
  const fixtures = join(tmp, "home");
  mkdirSync(fixtures);

  // Stand-ins for claude and codex, for the test blimpd's login shell to find: they print what they
  // were started with and echo input. Max's real ones, his keys and ~/.codex are never used.
  const bin = join(tmp, "bin");
  mkdirSync(bin);
  for (const cmd of ["claude", "codex"]) writeFileSync(join(bin, cmd), `#!/bin/sh\necho "fake ${cmd} [$*]"\nexec cat\n`, { mode: 0o755 });
  const cleanPath = `${bin}:${pathWithout(process.env.PATH, join(tmp, "path"), "agy")}`;
  // The login shell's profile puts it on PATH, as nvm does for the real one (/etc/profile resets PATH).
  writeFileSync(join(fixtures, ".profile"), `PATH="${cleanPath}"\n`);

  // Two sleeping browser tabs in ~/sleepy, for browser.spec.ts: blimpd reads its tabs.json only as
  // it starts, and a tab goes to sleep by itself only after an hour. The spec serves their pages on
  // this port.
  const sleptPort = await freePort();
  mkdirSync(join(fixtures, "sleepy"));
  mkdirSync(join(tmp, "browser"), { mode: 0o700 });
  writeFileSync(
    join(tmp, "browser", "tabs.json"),
    JSON.stringify(["one", "two"].map((n, i) => ({ folder: join(fixtures, "sleepy"), url: `http://127.0.0.1:${sleptPort}/${n}`, id: `slept-${n}`, title: `Slept ${n}`, asleep: true, madeAt: i + 1 }))),
  );
  process.env.BLIMP_E2E_SLEPT_PORT = String(sleptPort);

  const log = openSync(join(tmp, "blimpd.log"), "a");
  const children: ChildProcess[] = [];
  const cleanups: (() => void)[] = [];
  // No pipes to children: a zmx daemon started under them would inherit and hold them open.
  const blimpd = spawn("bun", [join(repo, "src/main.ts"), "serve"], {
    // SHELL: New shell starts a login shell in the empty home, where zsh would open its
    // first-run menu (and take the test's typing) for want of a .zshrc.
    // The server browser's Chromium is Playwright's, in the real home (blimpd's is the fixtures).
    env: {
      ...process.env,
      HOME: fixtures,
      PLAYWRIGHT_BROWSERS_PATH: process.env.PLAYWRIGHT_BROWSERS_PATH || join(homedir(), ".cache", "ms-playwright"),
      SHELL: "/bin/bash",
      BLIMPD_SOCKET: sock,
      CLAUDE_CONFIG_DIR: join(tmp, "claude"),
      ANTIGRAVITY_APP_DATA_DIR: join(tmp, "antigravity"),
      PATH: cleanPath,
      CODEX_HOME: "",
    },
    stdio: ["ignore", log, log],
  });
  children.push(blimpd);

  const teardown = async () => {
    await killTestSessions().catch(() => {});
    for (const fn of cleanups) fn();
    for (const c of children) c.kill();
    rmSync(tmp, { recursive: true, force: true });
    rmSync(zmxDir, { recursive: true, force: true });
  };

  try {
    await until("blimpd's socket", () => existsSync(sock) && existsSync(join(tmp, "token")));
    const token = readFileSync(join(tmp, "token"), "utf8").trim();
    let port: number;
    let via: string;
    if (process.env.BLIMP_E2E_DIRECT === "1") {
      const fwd = await forwardUnix(sock);
      cleanups.push(fwd.close);
      port = fwd.port;
      via = "the local socket forwarder";
    } else {
      port = await freePort();
      const host = process.env.BLIMP_E2E_HOST || "localhost";
      const ssh = spawn(
        "ssh",
        [
          "-N",
          ...["-o", "BatchMode=yes", "-o", "ExitOnForwardFailure=yes", "-o", "ControlMaster=no", "-o", "ControlPath=none"],
          ...["-L", `127.0.0.1:${port}:${sock}`, host],
        ],
        { stdio: ["ignore", log, log] },
      );
      children.push(ssh);
      via = "the SSH tunnel";
    }
    const base = `http://127.0.0.1:${port}`;
    await until(via, async () => (await fetch(`${base}/health`, { headers: { Authorization: `Bearer ${token}` } })).ok);

    process.env.BLIMP_E2E_BASE = base;
    process.env.BLIMP_E2E_TOKEN = token;
    process.env.BLIMP_E2E_STATUS = join(tmp, "status");
    process.env.BLIMP_E2E_FIXTURES = fixtures;
    process.env.BLIMP_E2E_CLAUDE = join(tmp, "claude");
  } catch (e) {
    const logText = readFileSync(join(tmp, "blimpd.log"), "utf8").slice(-2000);
    await teardown();
    throw new Error(`${(e as Error).message}\nblimpd/ssh log:\n${logText}`, { cause: e });
  }
  return teardown;
}
